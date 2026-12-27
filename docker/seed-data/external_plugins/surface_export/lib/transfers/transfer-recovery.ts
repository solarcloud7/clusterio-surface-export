import type { ActiveTransfer, IControllerPlugin, PersistedTransactionLog } from "../common/controller-types.js";
import { isAdmissionSettled, isJobObservationPending } from "../../shared/operation-lifecycle.js";
import { isQueueRetirement } from "../history/audit-ledger.js";
import { createOperationRecord } from "./operation-record.js";
import type { QueueEntry, TransferRequestQueue } from "./transfer-request-queue.js";

type RecoveryState = Pick<IControllerPlugin, "activeTransfers" | "pendingTransfers" | "persistedTransactionLogs"
	| "auditIndex" | "transactionLogs" | "txLogger" | "retireQueueAuditRow">;

// The queue journal must already name the canonical ID. The live handoff and a restart
// interrupted at that boundary both move the marker's history to the same owner.
export function adoptQueueHistory(state: RecoveryState, marker: string, id: string) {
	if (!isQueueRetirement(marker, id)) return;
	const events = state.transactionLogs?.get(marker)
		?? state.persistedTransactionLogs.find(log => log.transferId === marker)?.events;
	state.activeTransfers.delete(marker);
	state.transactionLogs?.delete(marker);
	state.persistedTransactionLogs = state.persistedTransactionLogs.filter(log => log.transferId !== marker);
	return events;
}

function sameAttempt(startedAt: number | null | undefined, other: number | null | undefined) {
	return startedAt != null && startedAt === other;
}

// Timers and clocks do not survive a restart. Their recorded measurements do.
export function restoreCheckpoint(operation: ActiveTransfer, detail?: PersistedTransactionLog) {
	if (!detail) return;
	const { transferInfo: info, summary } = detail;
	operation.sourceExportId ??= info.sourceExportId;
	operation.destinationJobId ??= info.destinationJobId ?? undefined;
	operation.jobEpoch ??= info.jobEpoch ?? undefined;
	operation.queuedRequestId ??= info.queuedRequestId ?? undefined;
	operation.arrivalWarnings ??= info.arrivalWarnings ?? undefined;
	if (!summary) return;
	operation.validationResult ??= summary.validation;
	operation.sourceVerification ??= summary.sourceVerification ?? undefined;
	operation.exportMetrics ??= summary.export;
	operation.importMetrics ??= summary.import;
	operation.payloadMetrics ??= summary.payload ?? undefined;
	operation.timing ??= summary.timing ?? undefined;
}

// A queue entry describes dispatch, a pending intent owns cleanup, and the ledger can
// contain the final verdict even when the last whole-file detail write never finished.
export class TransferRecovery {
	constructor(
		private state: RecoveryState,
		private queue: TransferRequestQueue,
		private observe: (operation: ActiveTransfer) => void,
	) {}

	private settled(id: string, startedAt: number | null | undefined, detail?: PersistedTransactionLog) {
		const row = this.state.auditIndex?.get(id);
		if (!row || row.rowKind !== "terminal" || !sameAttempt(startedAt, row.startedAt)
			|| !isAdmissionSettled(row) || this.state.pendingTransfers?.has(id)
			|| (detail && detail.savedAt > row.savedAt)) {
			return Boolean(detail && isAdmissionSettled(detail.transferInfo));
		}
		if (detail) {
			// The compact row truncates errors. Keep the full detail for an identical checkpoint.
			if (detail.savedAt === row.savedAt && detail.transferInfo.status === row.status
				&& isAdmissionSettled(detail.transferInfo)) return true;
			// Keep the events that survived. The list and detail views must report the same outcome.
			const outcome = { status: row.status, completedAt: row.completedAt, failedAt: row.failedAt, error: row.error,
				arrivalWarnings: row.arrivalWarnings ?? detail.transferInfo.arrivalWarnings };
			Object.assign(detail.transferInfo, outcome, {
				timingPendingRecovery: false, sourceRollback: row.sourceRollback, sourceRestored: row.sourceRestored,
				lateDestinationCleanup: row.lateDestinationCleanup, observedDurationMs: row.observedDurationMs,
			});
			delete detail.transferInfo.jobObservation;
			detail.summary = { ...detail.summary, ...outcome, result: row.status === "completed" ? "SUCCESS" : "FAILED" };
		}
		return true;
	}

	async restoreAdmission(entry: QueueEntry) {
		const { operation } = entry;
		const id = operation.transferId;
		if (id !== entry.id) {
			await this.state.retireQueueAuditRow(entry.id, id);
		}
		const markerEvents = adoptQueueHistory(this.state, entry.id, id);
		const detail = this.state.persistedTransactionLogs.find(log =>
			log.transferId === id && sameAttempt(operation.startedAt, log.transferInfo.startedAt));
		if (this.settled(id, operation.startedAt, detail) || this.state.pendingTransfers?.get(id)?.rollbackPending) return;
		restoreCheckpoint(operation, detail);
		const events = detail?.events ?? markerEvents;
		if (events) this.state.transactionLogs.set(id, [...events]);
		if (isAdmissionSettled(operation) && !this.state.pendingTransfers?.has(id)) {
			// The process stopped between the final queue write and removal. Only the
			// journal survived. Keep its outcome without reserving the route again.
			this.state.activeTransfers.set(id, operation);
			this.state.txLogger.logTransactionEvent(id, "queue_recovered", "Recovered the recorded transfer outcome after restart");
			await this.state.txLogger.persistTransactionLog(id);
			return;
		}
		if (operation.status === "queued") {
			operation.error = "Queue interrupted by controller restart; no export was started. Submit again to transfer.";
			operation.status = "error";
			operation.failedAt = Date.now();
			this.state.activeTransfers.set(id, operation);
			this.state.txLogger.logTransactionEvent(id, "queue_interrupted", operation.error, {});
			await this.state.txLogger.persistTransactionLog(id);
		} else {
			this.queue.entries.set(entry.id, entry);
			const handoff = this.queue.handoffs.get(id);
			if (operation.status === "transporting") {
				operation.status = handoff && !handoff.cancelledBy ? "awaiting_validation" : "preparing";
			} else if (id === entry.id && operation.status === "cleanup_failed" && operation.timingPendingRecovery) {
				operation.status = "preparing";
			}
			delete operation.completedAt;
			delete operation.observedDurationMs;
			this.track(operation);
			if (markerEvents && !detail) await this.state.txLogger.persistTransactionLog(id, false);
		}
	}

	restoreDetails() {
		for (const record of this.state.persistedTransactionLogs) {
			const { transferId: id, transferInfo: info } = record;
			if (this.state.activeTransfers.has(id) || this.state.pendingTransfers?.get(id)?.rollbackPending
				|| this.settled(id, info.startedAt, record)
				|| (!isJobObservationPending(info.status) && info.status !== "transporting")) continue;
			const kind = info.operationType || "transfer";
			const binding = this.queue.handoffs.get(id);
			const cancelled = binding?.cancelledBy === id && binding.destination === info.targetInstanceId;
			let status = info.status;
			if (kind === "import") status = "awaiting_completion";
			else if (status === "transporting") status = cancelled ? "preparing" : "awaiting_validation";
			const operation = createOperationRecord(kind, { operationId: id,
				status,
				platformName: info.platformName ?? undefined, forceName: info.forceName ?? undefined,
				platformUid: info.platformUid ?? undefined, platformIndex: info.platformIndex ?? undefined,
				sourceExportId: info.sourceExportId ?? undefined, sourceInstanceId: info.sourceInstanceId ?? -1,
				targetInstanceId: info.targetInstanceId ?? -1, exportId: info.exportId, startedAt: info.startedAt ?? null });
			restoreCheckpoint(operation, record);
			if (record.events) this.state.transactionLogs.set(id, [...record.events]);
			this.track(operation);
		}
	}

	private track(operation: ActiveTransfer) {
		operation.awaitingLateVerdict = operation.operationType === "transfer" && !operation.validationResult;
		operation.timingPendingRecovery = operation.operationType === "transfer";
		operation.jobObservation = { state: "unavailable", message: "Status unavailable",
			reason: "Controller restarted; awaiting current job status" };
		this.state.activeTransfers.set(operation.transferId, operation);
		this.observe(operation);
	}
}
