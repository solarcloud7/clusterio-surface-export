import { performance } from "node:perf_hooks";
import {
	coercePlatformIndex,
	getErrorMessage,
	isBenignUnlockError,
	makeCanonicalTransferId,
	parseCanonicalTransferId,
} from "../../helpers.js";
import { hasRecordedOutcome } from "../../shared/operation-lifecycle.js";
import type { JobStatusBatch } from "../../shared/job-status.js";
import type { SourceTransferLockStateResponse } from "../../messages.js";
import type { ActiveTransfer, IControllerPlugin, PendingTransferIntent } from "../common/controller-types.js";
import { timed, timingContext } from "../history/timing.js";
import { isGeneration, isLineage, transferCommitDecision } from "../lineage/lineage-registry.js";
import { unreadableFile } from "../storage/controller-files.js";
import { normalizeSourceTransferLockState } from "./source-lock-state.js";
import type { TransferRequestQueue } from "./transfer-request-queue.js";

const ROLLBACK_RETRY_INITIAL_MS = 30_000;
const ROLLBACK_RETRY_MAX_MS = 10 * 60_000;

export interface RollbackServiceHost {
	isStopped(): boolean;
	isStarting(transferId: string): boolean;
	updateTransfer(transfer: ActiveTransfer): void;
	pruneOldTransfers(): void;
	clearInterruptedSource(transferId: string): void;
	markPendingRollback(
		transferId: string,
		details?: { reason?: string; validation?: PendingTransferIntent["rollbackValidation"] },
	): Promise<boolean>;
	sendUnlockRequest(sourceInstanceId: number, platformIndex: number, forceName: string, platformName?: string, sourceJobId?: string): Promise<string | null>;
	tryUnlockSource(transferId: string, transfer: ActiveTransfer): Promise<string | null>;
}

/**
 * Owns source lock queries, unlock execution with retry backoff, interrupted-source cleanup,
 * abort broadcasts, and conclusive absent-destination reconciliation after controller restarts.
 */
export class TransferRollbackService {
	readonly rollbackRetries = new Map<string, { dueAt: number; delayMs: number }>();

	constructor(
		private readonly plugin: IControllerPlugin,
		private readonly messages: typeof import("../../messages.js"),
		private readonly requestQueue: TransferRequestQueue,
		private readonly host: RollbackServiceHost,
	) {}

	async broadcastTransferAbort(transfer: ActiveTransfer, reason: string) {
		const msg = new this.messages.TransferStatusUpdate({
			transferId: transfer.transferId,
			platformName: transfer.platformName,
			message: `Platform '${transfer.platformName}' aborted transfer: ${reason}`,
			color: "red",
		});
		for (const instanceId of [transfer.sourceInstanceId, transfer.targetInstanceId]) {
			try {
				await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo({ instanceId }, msg));
			} catch (err: unknown) {
				this.plugin.logger.warn(`Failed to broadcast transfer status to instance ${instanceId}: ${getErrorMessage(err)}`);
			}
		}
	}

	async sendUnlockRequest(
		sourceInstanceId: number,
		platformIndex: number,
		forceName: string,
		platformName?: string,
		sourceJobId?: string,
	): Promise<string | null> {
		if (coercePlatformIndex(platformIndex) === null) return `invalid platformIndex: ${String(platformIndex)}`;
		try {
			const resp = await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: sourceInstanceId },
				new this.messages.UnlockSourcePlatformRequest({
					platformIndex,
					platformName: platformName ?? null,
					forceName,
					operationId: sourceJobId ? makeCanonicalTransferId(sourceInstanceId, sourceJobId)
						: timingContext.getStore()?.operationId ?? timingContext.getStore()?.jobId,
				}),
			));
			if (resp?.success) return null;
			const err = resp?.error || "Unknown unlock error";
			if (isBenignUnlockError(err)) return null;
			return err;
		} catch (err: unknown) {
			return getErrorMessage(err);
		}
	}

	async tryUnlockSource(transferId: string, transfer: ActiveTransfer) {
		transfer.sourceRollback = "attempted";
		this.plugin.txLogger.logTransactionEvent(transferId, "rollback_attempt", "Unlocking source platform", {});
		let err;
		const sourceJobId = transfer.sourceExportId || parseCanonicalTransferId(transferId)?.sourceJobId;
		try {
			err = await timed("Rollback unlock round trip", "round-trip", () => this.host.sendUnlockRequest(
				transfer.sourceInstanceId,
				transfer.platformIndex,
				transfer.forceName || "player",
				sourceJobId ? undefined : transfer.platformName,
				sourceJobId,
			));
		} catch (error) {
			transfer.sourceRollback = "failed";
			throw error;
		}
		if (!err) {
			transfer.sourceRollback = "succeeded";
			this.plugin.txLogger.logTransactionEvent(transferId, "rollback_success", "Source platform unlocked", {});
			return null;
		}
		transfer.sourceRollback = "failed";
		this.plugin.txLogger.logTransactionEvent(transferId, "rollback_failed", `Unlock failed: ${err}`, { error: err });
		return err;
	}

	async querySourceLockState(
		transfer: Pick<ActiveTransfer, "sourceInstanceId" | "platformIndex" | "platformName" | "forceName">,
		sourceJobId: string,
	): Promise<SourceTransferLockStateResponse> {
		try {
			return normalizeSourceTransferLockState(await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: transfer.sourceInstanceId },
				new this.messages.GetSourceTransferLockStateRequest({
					transferId: sourceJobId,
					platformIndex: transfer.platformIndex,
					platformName: transfer.platformName,
					forceName: transfer.forceName || "player",
				}))));
		} catch (error) {
			return { state: "unknown/offline", transferId: sourceJobId, error: getErrorMessage(error) };
		}
	}

	async reconcileInterruptedSourceMeasured(transfer: ActiveTransfer) {
		if (this.requestQueue.admissionError) return;
		const canonical = makeCanonicalTransferId(transfer.sourceInstanceId, transfer.sourceExportId!);
		const binding = this.requestQueue.handoffs.get(canonical);
		if (this.host.isStarting(canonical) && binding?.cancelledBy !== transfer.transferId) return;
		if (binding && binding.cancelledBy !== transfer.transferId) {
			const tracked = this.plugin.activeTransfers.get(canonical);
			if (!tracked || tracked === transfer) return;
			transfer.error = `Admission continued as ${canonical}; inspect that transfer for its outcome`;
		} else {
			if (!binding) await this.requestQueue.claimHandoff(canonical, transfer.targetInstanceId, transfer.transferId);
			const error = await this.host.tryUnlockSource(transfer.transferId, transfer);
			if (error) {
				transfer.jobObservation = { state: "unavailable", message: "Source cleanup needs attention", reason: error };
				this.host.updateTransfer(transfer);
				await this.plugin.txLogger.persistTransactionLog(transfer.transferId);
				return;
			}
			transfer.error = "Transfer stopped before import admission. Source export resolved and unlocked; submit a new transfer.";
		}
		transfer.status = "failed";
		transfer.failedAt = Date.now();
		transfer.timingPendingRecovery = false;
		transfer.awaitingLateVerdict = false;
		delete transfer.jobObservation;
		this.host.clearInterruptedSource(transfer.transferId);
		this.plugin.txLogger.logTransactionEvent(transfer.transferId, "admission_reconciled", transfer.error, { canonicalTransferId: canonical });
		this.host.updateTransfer(transfer);
		await this.plugin.txLogger.persistTransactionLog(transfer.transferId);
	}

	async reconcileAbsentDestination(intent: PendingTransferIntent, transfer: ActiveTransfer): Promise<{ sourceResolved: boolean }> {
		const transferId = intent.transferId;
		if (this.host.isStopped() || this.host.isStarting(transferId)
			|| this.requestQueue.admissionError
			|| transfer.destinationJobId
			|| !this.plugin.isInstanceOnline(intent.sourceInstanceId)
			|| !this.plugin.isInstanceOnline(intent.targetInstanceId)) {
			return { sourceResolved: false };
		}
		if (!isLineage(intent.lineage) || !isGeneration(intent.lineageGeneration)
			|| unreadableFile(this.plugin, "platformHistories")
			|| this.plugin.lineageRegistry.loadError
			|| typeof this.plugin.lineageRegistry.get !== "function") {
			return { sourceResolved: false };
		}
		const commit = {
			lineage: intent.lineage,
			transferId,
			sourceInstanceId: intent.sourceInstanceId,
			targetInstanceId: intent.targetInstanceId,
			fromGeneration: intent.lineageGeneration,
			toGeneration: intent.lineageGeneration + 1,
			platformName: intent.sourcePlatformName,
			forceName: intent.forceName || "player",
		};
		if (transferCommitDecision(this.plugin.lineageRegistry.get(intent.lineage), commit) !== "write") {
			return { sourceResolved: false };
		}
		const sourceJobId = transfer.sourceExportId || intent.sourceExportId || parseCanonicalTransferId(transferId)?.sourceJobId;
		if (!sourceJobId) return { sourceResolved: false };
		const canonical = makeCanonicalTransferId(intent.sourceInstanceId, sourceJobId);
		if (canonical !== transferId) return { sourceResolved: false };
		const binding = this.requestQueue.handoffs.get(canonical);
		if (binding && binding.destination !== intent.targetInstanceId) return { sourceResolved: false };

		let destinationEpoch: string;
		let sourceState: SourceTransferLockStateResponse;
		try {
			// Query by operationId only so Lua searches import_sessions, async_jobs, and async_job_results.
			const batch: JobStatusBatch = await this.plugin.controller.sendTo(
				{ instanceId: intent.targetInstanceId },
				new this.messages.JobsStatusRequest([{ operationId: transferId }]),
			);
			if (batch?.version !== 1 || typeof batch.epoch !== "string" || batch.epoch === "" || !Array.isArray(batch.jobs)) {
				return { sourceResolved: false };
			}
			const job = batch.jobs.find(entry => entry.operationId === transferId);
			if (!job || job.state !== "unavailable" || job.phase || job.error || job.completion) {
				return { sourceResolved: false };
			}
			destinationEpoch = batch.epoch;

			const presence = (await this.plugin.lineagePresence(new Map([[intent.targetInstanceId, new Set([intent.lineage])]])))
				.get(`${intent.targetInstanceId}\u0000${intent.lineage}`);
			if (presence?.state !== "absent") {
				return { sourceResolved: false };
			}

			sourceState = await this.querySourceLockState(transfer, sourceJobId);
			if (sourceState.state !== "pre_commit") {
				return { sourceResolved: false };
			}
		} catch (error) {
			this.plugin.logger.warn(`Destination absence check for ${transferId} could not complete; protection retained: ${getErrorMessage(error)}`);
			return { sourceResolved: false };
		}

		if (this.host.isStopped() || this.host.isStarting(transferId)
			|| this.requestQueue.admissionError
			|| this.plugin.pendingTransfers?.get(transferId) !== intent
			|| !transfer.awaitingLateVerdict) {
			return { sourceResolved: false };
		}

		// Cancel the handoff in transferQueue BEFORE persisting rollbackPending in openTransfers:
		// if a crash occurs between the two writes, recoverPendingTransfers detects the cancelled handoff.
		if (!binding || !binding.cancelledBy) {
			await this.requestQueue.cancelHandoff(canonical, intent.targetInstanceId, transferId);
		}
		const reason = "Transfer interrupted before import reached destination; destination confirmed no job, hold, or platform copy. Source restored.";
		await this.host.markPendingRollback(transferId, { reason });
		transfer.error = reason;
		transfer.failedAt = Date.now();
		this.plugin.txLogger.logTransactionEvent(transferId, "destination_absent_rollback", reason, {
			sourceState: sourceState.state,
			destinationEpoch,
		});
		return this.recoverRollback(intent, transfer);
	}

	async recoverRollback(intent: PendingTransferIntent, transfer: ActiveTransfer): Promise<{ sourceResolved: boolean }> {
		const transferId = intent.transferId;
		// A rejected import can leave a destination copy. Keep that warning even
		// if the process stopped before the detailed validation log was written.
		const verdict = intent.rollbackValidation;
		if (verdict) {
			transfer.validationResult = { ...verdict, ...transfer.validationResult };
			transfer.failedStage ??= verdict.failedStage;
			if (verdict.cleanup_failed && transfer.status !== "cleanup_failed") {
				transfer.status = "cleanup_failed";
				transfer.error = [verdict.mismatchDetails, verdict.cleanup_error || "destination discard failed"].filter(Boolean).join("; ");
			}
		} else if (intent.rollbackReason && !transfer.error) {
			transfer.error = intent.rollbackReason;
		}
		if (!hasRecordedOutcome(transfer.status)) {
			transfer.status = "failed";
			transfer.awaitingLateVerdict = false;
		}
		const sourceJobId = transfer.sourceExportId || intent.sourceExportId || parseCanonicalTransferId(transferId)?.sourceJobId;
		const source: SourceTransferLockStateResponse = sourceJobId ? await this.querySourceLockState(transfer, sourceJobId)
			: { state: "identity_mismatch", transferId, error: "source job identity unavailable" };
		if (source.state === "unlocked") {
			this.plugin.txLogger.logTransactionEvent(transferId, "rollback_resolved",
				"Source platform is live and no longer locked; the rejected transfer's source is released", { sourceState: source.state });
			transfer.sourceRollback = "released";
			return this.settleRollback(transferId, transfer);
		}
		if (source.state !== "pre_commit") {
			return this.rollbackWaiting(transferId, transfer, `Source lock state ${source.state}${source.error ? `: ${source.error}` : ""}`);
		}
		const retry = this.rollbackRetries.get(transferId);
		if (retry && performance.now() < retry.dueAt) return { sourceResolved: false };
		// The original rollback marker write may have failed in this process.
		await this.plugin.persistPendingTransfers(transferId);
		const error = await this.host.tryUnlockSource(transferId, transfer);
		if (!error) return this.settleRollback(transferId, transfer);
		const delayMs = Math.min(retry ? retry.delayMs * 2 : ROLLBACK_RETRY_INITIAL_MS, ROLLBACK_RETRY_MAX_MS);
		this.rollbackRetries.set(transferId, { dueAt: performance.now() + delayMs, delayMs });
		return this.rollbackWaiting(transferId, transfer, `Source unlock refused: ${error}`);
	}

	private async rollbackWaiting(transferId: string, transfer: ActiveTransfer, reason: string) {
		const observation = { state: "unavailable" as const, message: "Source rollback needs attention", reason };
		if (JSON.stringify(transfer.jobObservation) !== JSON.stringify(observation)) {
			transfer.jobObservation = observation;
			this.host.updateTransfer(transfer);
			await this.plugin.txLogger.persistTransactionLog(transferId);
		}
		return { sourceResolved: false };
	}

	private async settleRollback(transferId: string, transfer: ActiveTransfer): Promise<{ sourceResolved: true }> {
		const destinationCleanupError = transfer.validationResult?.cleanup_failed === true;
		if (transfer.status !== "cleanup_failed" && !destinationCleanupError) {
			transfer.status = "failed";
			const rollbackReason = this.plugin.pendingTransfers?.get(transferId)?.rollbackReason;
			transfer.error = String(transfer.validationResult?.mismatchDetails || rollbackReason || transfer.error || "Transfer interrupted before destination validation");
		}
		if (!destinationCleanupError) transfer.timingPendingRecovery = false;
		transfer.awaitingLateVerdict = false;
		delete transfer.jobObservation;
		this.rollbackRetries.delete(transferId);
		this.host.updateTransfer(transfer);
		await this.plugin.txLogger.persistTransactionLog(transferId);
		this.host.pruneOldTransfers();
		return { sourceResolved: true };
	}
}
