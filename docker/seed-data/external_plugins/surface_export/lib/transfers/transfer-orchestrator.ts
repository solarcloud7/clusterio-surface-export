import { watchDestination } from "../connections/chat-relay.js";
import { fileProblemText, unreadableFile } from "../storage/controller-files.js";
import { FailureLog, stackOf } from "../common/failure-log.js";
import { TransferAdmission, type TransferStartResult } from "./transfer-admission.js";
import { performance } from "node:perf_hooks";
import { timed, timedSync, timingContext } from "../history/timing.js";
import { wait } from "@clusterio/lib";
import { normalizeExportMetrics, getErrorMessage, isSessionLostError, isBenignUnlockError, coercePlatformIndex, DEFAULT_VALIDATION_TIMEOUT_SECONDS, MIN_VALIDATION_TIMEOUT_SECONDS, MAX_VALIDATION_TIMEOUT_SECONDS, buildPayloadMetrics, buildImportMetrics, makeCanonicalTransferId, parseCanonicalTransferId } from "../../helpers.js";
import { createOperationRecord } from "./operation-record.js";
import { shownError, type TransferRequestQueue, type QueueEntry, type QueuedTransferRequest } from "./transfer-request-queue.js";
import { hasRecordedOutcome, isSourceJobPending, isDestinationJobPending, isJobObservationPending } from "../../shared/operation-lifecycle.js";
import { TransferRecovery, adoptQueueHistory, restoreCheckpoint } from "./transfer-recovery.js";
import { JobObserver } from "./job-observer.js";
import { readImportReport } from "./import-report.js";
import { isInstanceRouteRejection } from "../common/request-errors.js";
import { isGeneration, isLineage, lineageCommitPlan, transferCommitDecision } from "../lineage/lineage-registry.js";
import { normalizeSourceTransferLockState } from "./source-lock-state.js";
import { activateDestinationHold, discardDestinationHold, verifyDestinationHold } from "./destination-gate.js";
import type { JobStatus, JobStatusBatch } from "../../shared/job-status.js";
import type { SimpleResponse, TransferValidationEvent, ValidationResult, ExportMetrics, PassengerManifestEntry,
	SourceTransferLockStateResponse } from "../../messages.js";
import type { IControllerPlugin, ActiveTransfer, StoredExport, PendingTransferIntent } from "../common/controller-types.js";

const ROLLBACK_RETRY_INITIAL_MS = 30_000;
const ROLLBACK_RETRY_MAX_MS = 10 * 60_000;

export class JobObservationStopped extends Error {}

function mergeExportMetrics(storedMetrics: ExportMetrics | null | undefined, runtimeMetrics: Record<string, unknown> | null | undefined) {
	const merged = {
		...normalizeExportMetrics((storedMetrics || null) as Record<string, unknown> | null),
		...normalizeExportMetrics(runtimeMetrics || null),
	};
	return Object.keys(merged).length ? merged : null;
}

export class TransferOrchestrator {
	private plugin: IControllerPlugin;
	private messages: typeof import("../../messages.js");
	private settlingTransfers = new Map<string, Promise<void>>();
	private startingTransfers = new Map<string, { targetInstanceId: number; result: Promise<TransferStartResult> }>();
	readonly requestQueue: TransferRequestQueue;
	private readonly admission: TransferAdmission;
	private recoveryRunning = false;
	private readonly recovery: TransferRecovery;
	private readonly observer: JobObserver;
	private observationDue = new Map<string, number>();
	private restoredExports = new Set<string>();
	private interruptedSources = new Set<string>();
	private exportReads = new Map<string, {epoch: string; error?: string}>();
	private rollbackRetries = new Map<string, { dueAt: number; delayMs: number }>();
	private stopped = false;
	private readonly failures = new FailureLog();

	stop() {
		this.stopped = true;
		this.requestQueue.stop();
		for (const transfer of this.plugin.activeTransfers.values()) {
			if (transfer.validationTimeout) clearTimeout(transfer.validationTimeout);
		}
	}

	constructor(plugin: IControllerPlugin, messages: typeof import("../../messages.js")) {
		this.plugin = plugin;
		this.messages = messages;
		this.observer = new JobObserver(async (instanceId, jobs) => {
			if (!this.plugin.isInstanceOnline(instanceId)) return {version: 1, epoch: "", observedTick: 0,
				jobs: jobs.map(ref => ({...ref, state: "unavailable" as const, error: "Instance is offline or unknown"}))};
			return this.plugin.controller.sendTo({instanceId}, new this.messages.JobsStatusRequest(jobs));
		});
		this.admission = new TransferAdmission(plugin, operation => this.updateTransfer(operation),
			entry => this.runQueuedRequest(entry), entry => this.recovery.restoreAdmission(entry));
		this.requestQueue = this.admission.requestQueue;
		this.recovery = new TransferRecovery(plugin, this.requestQueue, operation => {
			if (operation.operationType === "export") this.restoredExports.add(operation.transferId);
			if (operation.operationType === "transfer" && operation.status === "preparing") {
				this.interruptedSources.add(operation.transferId);
			}
		});
	}

	get logger() { return this.plugin.logger; }
	get txLogger() { return this.plugin.txLogger; }
	get subscriptions() { return this.plugin.subscriptions; }

	async observeUnconfirmedExport(operation: ActiveTransfer, reason: string) {
		if (operation.status !== "in_progress") return;
		this.restoredExports.add(operation.transferId);
		operation.jobObservation = {state: "unavailable", message: "Status unavailable", reason};
		this.updateTransfer(operation);
		await this.txLogger.persistTransactionLog(operation.transferId);
	}

	restoreImportObservations() {
		this.recovery.restoreDetails();
	}

	async completeStoredExport(operation: ActiveTransfer, stored: StoredExport, recovered = false): Promise<void> {
		operation.platformName = stored.platformName || operation.platformName;
		operation.exportId = stored.exportId;
		operation.sourceInstanceId = stored.instanceId;
		operation.sourceInstanceName = this.plugin.platformTree.resolveInstanceName(stored.instanceId);
		operation.exportMetrics = mergeExportMetrics(stored.exportMetrics, {...operation.exportMetrics});
		operation.payloadMetrics = buildPayloadMetrics(stored.exportData || {}).payloadMetrics;
		operation.artifactSizeBytes = stored.size ?? operation.artifactSizeBytes ?? null;
		operation.status = "completed";
		operation.completedAt = Date.now();
		delete operation.jobObservation;
		if (recovered) delete operation.observedDurationMs;
		this.txLogger.logTransactionEvent(operation.transferId, "export_completed",
			recovered ? `Stored export confirmed after interrupted observation: ${stored.exportId}` : `Export ready for download: ${stored.exportId}`, {
				exportId: stored.exportId, durationMs: recovered ? null : this.txLogger.getObservedDuration(operation),
				exportMetrics: operation.exportMetrics, payloadMetrics: operation.payloadMetrics,
			});
		this.updateTransfer(operation);
		await this.txLogger.persistTransactionLog(operation.transferId);
		this.restoredExports.delete(operation.transferId);
		this.pruneOldTransfers();
	}

	async recoverPendingTransfers() {
		void this.observeInBackground();
		if (this.recoveryRunning) return;
		this.recoveryRunning = true;
		try {
			for (const intent of this.plugin.pendingTransfers?.values() || []) {
				const id = parseCanonicalTransferId(intent.transferId);
				const rollback = intent.rollbackPending === true;
				if (!id || id.sourceInstanceId !== intent.sourceInstanceId
					|| this.startingTransfers.has(intent.transferId)
					|| this.settlingTransfers.has(intent.transferId)) continue;
				const prior = this.plugin.persistedTransactionLogs?.find(entry => entry.transferId === intent.transferId);
				const auditRow = this.plugin.auditIndex?.get(intent.transferId);
				const matchesIntent = (info: { operationType?: string | null; sourceInstanceId?: number | null; targetInstanceId?: number | null; startedAt?: number | null } | undefined) =>
					Boolean(info)
					&& (info!.operationType == null || info!.operationType === "transfer")
					&& info!.sourceInstanceId === intent.sourceInstanceId
					&& info!.targetInstanceId === intent.targetInstanceId
					&& (intent.startedAt != null ? info!.startedAt === intent.startedAt : info!.startedAt == null);
				if (!rollback && (
					(auditRow?.rowKind === "terminal" && auditRow.status === "completed" && matchesIntent(auditRow))
					|| (prior?.transferInfo.status === "completed" && matchesIntent(prior.transferInfo))
				)) {
					const existing = this.plugin.activeTransfers.get(intent.transferId);
					if (existing) {
						existing.status = "completed";
						existing.timingPendingRecovery = false;
						existing.awaitingLateVerdict = false;
						existing.error = null;
						existing.completedAt ??= auditRow?.completedAt ?? prior?.transferInfo.completedAt ?? Date.now();
						delete existing.jobObservation;
						this.updateTransfer(existing);
					}
					const retire = this.plugin.removePendingTransfer(intent.transferId);
					this.settlingTransfers.set(intent.transferId, retire);
					try { await retire; } finally { this.settlingTransfers.delete(intent.transferId); }
					continue;
				}
				const cancelledHandoff = Boolean(this.requestQueue.handoffs.get(intent.transferId)?.cancelledBy);
				const effectiveRollback = rollback || cancelledHandoff;
				if (!this.plugin.isInstanceOnline(intent.sourceInstanceId)
					|| (!effectiveRollback && !this.plugin.isInstanceOnline(intent.targetInstanceId))) continue;
				let transfer = this.plugin.activeTransfers.get(intent.transferId);
				if (transfer && !effectiveRollback && !transfer.awaitingLateVerdict && !transfer.timingPendingRecovery
					&& !["cleanup_failed", "error"].includes(transfer.status)) continue;
				// Never re-import. Only a validated hold or a saved release receipt can pass verify.
				if (!transfer) {
					if (prior && (prior.transferInfo.sourceInstanceId !== intent.sourceInstanceId
						|| prior.transferInfo.targetInstanceId !== intent.targetInstanceId
						|| prior.transferInfo.platformIndex !== intent.sourcePlatformIndex)) continue;
					transfer = createOperationRecord("transfer", {
						operationId: intent.transferId, sourceInstanceId: intent.sourceInstanceId,
						targetInstanceId: intent.targetInstanceId, platformIndex: intent.sourcePlatformIndex,
						platformName: intent.sourcePlatformName, forceName: intent.forceName,
						exportId: intent.exportId, sourceExportId: intent.sourceExportId || id.sourceJobId,
						startedAt: intent.startedAt ?? null, status: prior?.transferInfo.status === "cleanup_failed" ? "cleanup_failed" : effectiveRollback ? "failed" : "awaiting_validation",
					});
					transfer.awaitingLateVerdict = !effectiveRollback && !prior?.summary?.validation;
					restoreCheckpoint(transfer, prior);
					if (prior?.events?.length && !this.plugin.transactionLogs?.has(intent.transferId)) {
						this.plugin.transactionLogs?.set(intent.transferId, [...prior.events]);
					}
					if (effectiveRollback) {
						transfer.sourceRollback = prior?.transferInfo.sourceRollback ?? "failed";
						transfer.error = prior?.transferInfo.error ?? intent.rollbackReason ?? null;
					}
					this.plugin.activeTransfers.set(intent.transferId, transfer);
					if (!effectiveRollback) this.observationDue.set(intent.transferId, performance.now() + this.getValidationTimeoutMs());
				}
				transfer.lineage = intent.lineage ?? null;
				transfer.lineageGeneration = intent.lineageGeneration ?? null;
				// The original terminal interval and this recovery are separate observations.
				// A restart provides no continuous monotonic origin for their combined duration.
				delete transfer.observedDurationMs;
				const current = transfer;
				const recovery = (async () => {
					let outcome: { sourceResolved: boolean; arrivalName?: string; current?: () => boolean; destinationHoldMissing?: boolean };
					if (effectiveRollback) {
						if (!intent.rollbackPending) {
							await this.markPendingRollback(intent.transferId);
						}
						outcome = await this.recoverRollback(intent, current);
					} else {
						outcome = await this.handleValidationSuccess(intent.transferId, current);
						if (!outcome.sourceResolved && outcome.destinationHoldMissing && current.awaitingLateVerdict
							&& !this.startingTransfers.has(intent.transferId)) {
							outcome = await this.reconcileAbsentDestination(intent, current);
						}
					}
					if (outcome.sourceResolved) {
						await this.plugin.removePendingTransfer(intent.transferId, outcome.arrivalName, outcome.current);
					}
				})();
				this.settlingTransfers.set(intent.transferId, recovery);
				try { await recovery; } finally { this.settlingTransfers.delete(intent.transferId); }
			}
		} finally { this.recoveryRunning = false; }
	}

	private async recoverExportArtifact(transfer: ActiveTransfer, epoch: string) {
		if (!transfer.sourceExportId || !epoch || !this.plugin.isInstanceOnline(transfer.sourceInstanceId)) return;
		const exportId = makeCanonicalTransferId(transfer.sourceInstanceId, transfer.sourceExportId);
		if (this.plugin.platformStorage.has(exportId)) return;
		let read = this.exportReads.get(transfer.transferId);
		const current = () => !this.stopped && this.exportReads.get(transfer.transferId) === read
			&& this.plugin.activeTransfers.get(transfer.transferId) === transfer
			&& isSourceJobPending(transfer.status)
			&& this.plugin.isInstanceOnline(transfer.sourceInstanceId)
			&& (!transfer.jobObservation?.epoch || transfer.jobObservation.epoch === epoch);
		if (read?.epoch !== epoch) {
			read = {epoch};
			this.exportReads.set(transfer.transferId, read);
			try {
				const response = await timed("Retained export retrieval round trip", "round-trip", () =>
					this.plugin.controller.sendTo({instanceId: transfer.sourceInstanceId},
						new this.messages.ReadExportRequest(transfer.sourceExportId!, epoch)));
				if (!current()) return;
				if (!response.success || response.exportId !== transfer.sourceExportId || response.epoch !== epoch || !response.exportData) {
					throw new Error(response.error || "Retained export response identity is unavailable or mismatched");
				}
				await this.plugin.handlePlatformExport(new this.messages.PlatformExportEvent({
					exportId: transfer.sourceExportId, instanceId: transfer.sourceInstanceId,
					platformIndex: transfer.platformIndex,
					platformName: response.exportData.platform_name || transfer.platformName,
					exportData: response.exportData, timestamp: Date.now(),
				}));
			} catch (error) {
				if (!current()) return;
				read.error = getErrorMessage(error);
				this.logger.warn(`Retained export ${exportId} could not be recovered: ${read.error}`);
			}
		}
		if (current() && read?.error && transfer.jobObservation && !this.plugin.platformStorage.has(exportId)) {
			transfer.jobObservation.message = "Export completed; payload unavailable";
			transfer.jobObservation.reason = read.error;
			this.updateTransfer(transfer);
		}
	}

	async waitForStoredExport(exportId: string) {
		const identity = parseCanonicalTransferId(exportId);
		for (;;) {
			if (this.stopped) throw new JobObservationStopped("Controller stopped observing; source ownership remains unresolved");
			const stored = this.plugin.platformStorage.get(exportId);
			if (stored) return stored;
			await this.observeJobs();
			const source = [...this.plugin.activeTransfers.values()].find(t => t.exportId === exportId
				|| (identity && t.sourceInstanceId === identity.sourceInstanceId && t.sourceExportId === identity.sourceJobId));
			if (source?.jobObservation?.state === "failed") throw new Error(source.jobObservation.reason || "Source export job failed");
			await wait(500);
		}
	}

	async broadcastTransferAbort(transfer: ActiveTransfer, reason: string) {
		const msg = new this.messages.TransferStatusUpdate({
			transferId: transfer.transferId,
			platformName: transfer.platformName,
			message: `Platform '${transfer.platformName}' aborted transfer: ${reason}`,
			color: "red",
		});
		for (const instanceId of [transfer.sourceInstanceId, transfer.targetInstanceId]) {
			try { await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo({ instanceId }, msg)); }
			catch (err: unknown) {
				this.logger.warn(`Failed to broadcast transfer status to instance ${instanceId}: ${getErrorMessage(err)}`);
			}
		}
	}

	updateTransfer(transfer: ActiveTransfer) {
		this.subscriptions.emitTransferUpdate(transfer);
		this.subscriptions.queueTreeBroadcast(transfer.forceName || "player");
	}

	async tryUnlockSource(transferId: string, transfer: ActiveTransfer) {
		transfer.sourceRollback = "attempted";
		this.txLogger.logTransactionEvent(transferId, "rollback_attempt", "Unlocking source platform", {});
		let err;
		const sourceJobId = transfer.sourceExportId || parseCanonicalTransferId(transferId)?.sourceJobId;
		try {
			err = await timed("Rollback unlock round trip", "round-trip", () => this.sendUnlockRequest(
				transfer.sourceInstanceId, transfer.platformIndex, transfer.forceName || "player", sourceJobId ? undefined : transfer.platformName,
				sourceJobId,
			));
		} catch (error) {
			transfer.sourceRollback = "failed";
			throw error;
		}
		if (!err) {
			transfer.sourceRollback = "succeeded";
			this.txLogger.logTransactionEvent(transferId, "rollback_success", "Source platform unlocked", {});
			return null;
		}
		transfer.sourceRollback = "failed";
		this.txLogger.logTransactionEvent(transferId, "rollback_failed", `Unlock failed: ${err}`, { error: err });
		return err;
	}



	async transferPlatform(exportId: string, targetInstanceId: number, exportMetrics: Record<string, unknown> | null = null, transferStartedAt: number | null = null, targetPlanet: string | null = null): Promise<TransferStartResult> {
		// Automatic gateway requests reach this path without browser queue admission.
		// An unreadable journal cannot prove that an earlier delivery never happened.
		if (this.requestQueue.admissionError) {
			return {success: false, safeToUnlockSource: false, error: `${this.requestQueue.admissionError} `
				+ "A platform that is already locked for this transfer stays locked: only the file shows whether it has left."};
		}
		const transferId = this.plugin.platformStorage.get(exportId)?.exportId || exportId;
		const starting = this.startingTransfers.get(transferId);
		if (starting) {
			if (starting.targetInstanceId !== targetInstanceId) {
				return { success: false, safeToUnlockSource: false,
					error: `Transfer ${transferId} is already starting for destination ${starting.targetInstanceId}` };
			}
			return starting.result;
		}
		const result = Promise.resolve().then(() => timingContext.run(this.txLogger.clock(transferId), () =>
			this.startTransfer(exportId, targetInstanceId, exportMetrics, transferStartedAt, targetPlanet)));
		this.startingTransfers.set(transferId, { targetInstanceId, result });
		try {
			return await result;
		} finally {
			this.startingTransfers.delete(transferId);
		}
	}

	private async startTransfer(exportId: string, targetInstanceId: number, exportMetrics: Record<string, unknown> | null, transferStartedAt: number | null, targetPlanet: string | null): Promise<TransferStartResult> {
		const exportData = this.plugin.platformStorage.get(exportId);
		if (!exportData) {
			return { success: false, error: unreadableFile(this.plugin, "exports") ?? `Export not found: ${exportId}`, safeToUnlockSource: true };
		}

		const transferId = exportData.exportId || exportId;
		const sourceExportId = exportData.sourceExportId || parseCanonicalTransferId(transferId)?.sourceJobId || transferId;
		const existingTransfer = this.plugin.activeTransfers.get(transferId);
		if (existingTransfer) {
			const live = existingTransfer.status === "transporting"
				|| existingTransfer.status === "awaiting_validation"
				|| existingTransfer.status === "awaiting_completion"
				|| existingTransfer.status === "in_progress";
			if (live) {
				if (existingTransfer.targetInstanceId !== targetInstanceId
					|| (this.requestQueue.handoffs.has(transferId) && this.requestQueue.handoffs.get(transferId)?.destination !== targetInstanceId)) {
					return { success: false, safeToUnlockSource: false,
						error: `Transfer ${transferId} is already active for destination ${existingTransfer.targetInstanceId}` };
				}
				return { success: true, transferId, message: `Transfer already active: ${transferId}` };
			}
		}
		if (existingTransfer || this.requestQueue.handoffs.has(transferId) || this.plugin.pendingTransfers?.has(transferId)
			|| this.plugin.auditIndex?.has(transferId)
			|| this.plugin.persistedTransactionLogs?.some(log => log.transferId === transferId)) {
			return {success: false, safeToUnlockSource: false,
				error: `Export ${transferId} already belongs to a handoff. Create a NEW export, or use Restore from snapshot for deliberate recovery.`};
		}
		// The readable queue journal showed above that this export was never handed to a destination, so its source may be released.
		const unreadable = this.admission.unreadableFileRefusal();
		if (unreadable) return { success: false, safeToUnlockSource: true, error: `${unreadable} The source platform is unchanged.` };
		if ([exportData.instanceId, targetInstanceId].some(id => this.plugin.recoveryReservations?.has(id))) {
			return { success: false, error: "Instance is reconciling its loaded save; retry after recovery completes",
				safeToUnlockSource: !this.plugin.recoveryReservations?.has(exportData.instanceId) };
		}
		const admittedRequestId = timingContext.getStore()?.jobId;
		const admitted = (admittedRequestId !== undefined && this.requestQueue.entries.has(admittedRequestId))
			|| [...this.requestQueue.entries.values()].some(entry => entry.operation.sourceInstanceId === exportData.instanceId
				&& entry.operation.sourceExportId === sourceExportId);
		const clusterPaused = admitted ? null : this.plugin.clusterPauseRefusal?.([exportData.instanceId, targetInstanceId]);
		if (clusterPaused) return { success: false, safeToUnlockSource: true, error: `${clusterPaused} The source platform is unchanged.` };
		const unlinked = this.admission.linkRefusal(exportData.instanceId, targetInstanceId);
		if (unlinked) return { success: false, safeToUnlockSource: true, error: `${unlinked} The source platform is unchanged.` };
		if (!this.plugin.isInstanceOnline(targetInstanceId)) {
			const name = this.plugin.platformTree.resolveInstanceName(targetInstanceId);
			return { success: false, safeToUnlockSource: true, error:
				`Destination instance ${name ? `"${name}" ` : ""}(${targetInstanceId}) is offline — `
				+ "transfer refused before starting. The source platform is unchanged; retry when the "
				+ "destination is running." };
		}
		for (const [instanceId, role] of [[exportData.instanceId, "source"], [targetInstanceId, "destination"]] as const) {
			const refusal = await this.plugin.autoPauseRefusal(instanceId, role);
			if (refusal) return { success: false, safeToUnlockSource: true, error: `${refusal} The source platform is unchanged.` };
		}
		const innerData = exportData.exportData;
		if (!isLineage(innerData?.lineage) || !isGeneration(innerData?.generation)) {
			return { success: false, safeToUnlockSource: true,
				error: "This export has no platform lineage and cannot be transferred. Create a new export; download is unaffected." };
		}
		if (innerData.purpose === "resolution") {
			return { success: false, safeToUnlockSource: false,
				error: "This export is a resolution snapshot and cannot be transferred. Download it or restore it deliberately instead." };
		}
		const presence = (await this.plugin.lineagePresence(new Map([[targetInstanceId, new Set([innerData.lineage as string])]])))
			.get(`${targetInstanceId}\u0000${innerData.lineage as string}`);
		if (presence?.state !== "absent") {
			return { success: false, safeToUnlockSource: true, error: presence?.state === "present"
				? "The destination already has a copy of this platform, possibly quarantined; resolve the quarantined copy first. The source platform is unchanged."
				: `The destination could not confirm it has no copy of this platform (${presence?.state === "unknown" ? presence.reason : "no answer"}). The source platform is unchanged.` };
		}
		const innerPlatform = innerData.platform as { force?: string } | undefined;
		const original = await this.querySourceLockState({ sourceInstanceId: exportData.instanceId, platformIndex: Number(exportData.platformIndex),
			platformName: exportData.platformName, forceName: String(innerData.force_name || innerPlatform?.force || "player") }, sourceExportId);
		if (original.state !== "pre_commit") {
			this.logger.warn(`Export ${transferId} was not sent; its original is ${original.state}${original.error ? `: ${original.error}` : ""}`);
			return { success: false, safeToUnlockSource: !["committed", "source_gone_matching_transfer"].includes(original.state),
				error: original.state === "unknown/offline"
					? "The server of the original ship could not be asked whether the ship is still locked for this transfer. Nothing was sent. Make sure that the server runs, then try again."
					: "The original ship is not locked for this export, so the stored copy could be a second ship or an old state of it. Nothing was sent. "
						+ "Start a normal transfer from the dashboard, the Gateway window or with clusterioctl surface-export start-transfer." };
		}
		timingContext.enterWith(this.txLogger.beginObservation(transferId));
		const { payloadMetrics, itemCounts, fluidCounts } = timedSync("Payload preparation", () => buildPayloadMetrics(innerData));
		const platformInfo = (innerData?.platform && typeof innerData.platform === "object"
			? innerData.platform
			: {}) as { force?: string };
		const mergedExportMetrics = mergeExportMetrics(exportData.exportMetrics, exportMetrics);

		const topLevelIndex = exportData.platformIndex;
		const sourcePlatformIndex = Number.isInteger(topLevelIndex) ? (topLevelIndex as number) : null;
		if (sourcePlatformIndex === null || sourcePlatformIndex < 1) {
			return { success: false, safeToUnlockSource: true, error: `Transfer aborted: source platform index unavailable (top-level=${String(topLevelIndex)})` };
		}

		const operation = createOperationRecord("transfer", {
			operationId: transferId,
			exportId,
			sourceExportId,
			artifactSizeBytes: exportData.size ?? null,
			platformName: exportData.platformName || "Unknown",
			platformUid: typeof exportData.exportData.platform_uid === "string" ? exportData.exportData.platform_uid : undefined,
			platformIndex: sourcePlatformIndex,
			forceName: String(innerData.force_name || platformInfo.force || "player"),
			sourceInstanceId: exportData.instanceId,
			sourceInstanceName: this.plugin.platformTree.resolveInstanceName(exportData.instanceId),
			targetInstanceId,
			targetInstanceName: this.plugin.platformTree.resolveInstanceName(targetInstanceId),
			startedAt: transferStartedAt ?? Date.now(),
			status: "transporting",
		});
		operation.payloadMetrics = payloadMetrics;
		operation.exportMetrics = mergedExportMetrics;
		operation.lineage = innerData.lineage as string;
		operation.lineageGeneration = innerData.generation as number;

		const finiteMs = (value: unknown): value is number =>
			typeof value === "number" && Number.isFinite(value) && value >= 0;
		const prepMs = mergedExportMetrics?.controllerExportPrepTotalMs;
		const exportPhase = finiteMs(prepMs) ? { name: "export", ms: prepMs } : null;
		if (exportPhase) {
			const exportEndMs = Date.now();
			operation.phases = {
				...(operation.phases ?? {}),
				[exportPhase.name]: {
					startMs: exportEndMs - exportPhase.ms,
					endMs: exportEndMs,
					durationMs: exportPhase.ms,
				},
			};
		}
		operation.sourceVerification = { itemCounts, fluidCounts };
		const queuedRequestId = timingContext.getStore()?.jobId;
		const queued = queuedRequestId ? this.requestQueue.entries.get(queuedRequestId) : undefined;
		await this.txLogger.archiveRecycledTransferId(transferId, operation.startedAt);
		if (queued) {
			operation.queuedRequestId = queued.id;
			operation.startedAt = queued.operation.startedAt;
			if (queued.operation.timing) operation.timing = { v: 1, records: queued.operation.timing.records.map(record => ({
				...record, operationId: record.operationId === queued.id ? transferId : record.operationId,
			})) };
			const previous = queued.operation;
			queued.operation = operation;
			try { await this.requestQueue.persist(); }
			catch (error) { queued.operation = previous; throw error; }
			const events = adoptQueueHistory(this.plugin, queued.id, transferId);
			if (events) this.plugin.transactionLogs.set(transferId, events);
		}
		this.plugin.activeTransfers.set(transferId, operation);
		if (queued) {
			// The marker's records are this transfer's now. The detail store is written at once, so a
			// restart cannot find the marker's record on disk and restore it as a second operation.
			await this.txLogger.persistTransactionLog(transferId, false);
			await this.plugin.retireQueueAuditRow(queued.id, transferId);
		}

		const transfer = this.plugin.activeTransfers.get(transferId);
		if (!transfer) {
			return { success: false, safeToUnlockSource: true, error: "Failed to initialize transfer state" };
		}
		const requestMs = mergedExportMetrics?.requestExportAndLockMs;
		const requestedAt = transferStartedAt ?? transfer.startedAt;
		if (finiteMs(requestMs) && requestedAt !== null) {
			this.txLogger.logTransactionEvent(transferId, "export_requested",
				`Export requested from ${transfer.sourceInstanceName || transfer.sourceInstanceId}`, {}, requestedAt);
			this.txLogger.logTransactionEvent(transferId, "export_returned",
				`Source returned export ${sourceExportId} after ${requestMs} ms`,
				{ requestExportAndLockMs: requestMs }, requestedAt + requestMs);
		}
		this.txLogger.logTransactionEvent(transferId, "transfer_created",
			`${transfer.platformName}: ${transfer.sourceInstanceName || transfer.sourceInstanceId} → ${transfer.targetInstanceName || targetInstanceId}`, {
				exportMetrics: mergedExportMetrics,
				payloadMetrics,
			});

		await this.plugin.recordTransferStarted(transfer);

		this.updateTransfer(transfer);

		let importAccepted = false;
		let dispatchAttempted = false;
		try {
			// Persist recovery intent BEFORE claiming the handoff or dispatching the import so any crash
			// at or after claimHandoff always leaves a durable recovery record on disk.
			await this.recordPendingIntent(this.pendingIntentFor(transfer, transferId));
			await this.requestQueue.claimHandoff(transferId, targetInstanceId);
			this.txLogger.startPhase(transferId, "transmission");
			dispatchAttempted = true;
			const response = await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: targetInstanceId },
				new this.messages.ImportPlatformRequest({
					exportId,
					exportData: { ...innerData, _transferId: transferId, _sourceInstanceId: exportData.instanceId,
						_lineage: transfer.lineage ?? undefined, _lineageGeneration: transfer.lineageGeneration ?? undefined },
					forceName: "player",
					targetPlanet,
				}),
			));
			const transmissionMs = this.txLogger.endPhase(transferId, "transmission");

			if (!response.success && !response.admissionUncertain) {
				return await this.handleImportFailure(transferId, response.error || "Import failed", transmissionMs);
			}

			importAccepted = true;
			transfer.destinationJobId = response.jobId;
			transfer.jobEpoch = response.epoch;
			this.enterAwaitingValidation(transfer, transferId);
			this.txLogger.logTransactionEvent(transferId, "import_started",
				`Awaiting validation; verify job status after ${(transfer.armedValidationTimeoutMs ?? DEFAULT_VALIDATION_TIMEOUT_SECONDS * 1000) / 1000}s`, { transmissionMs });

			return { success: true, transferId, message: `Transfer initiated: ${transferId}` };

		} catch (err: unknown) {
			const errMsg = getErrorMessage(err);
			this.logger.error(`Error transferring platform: ${stackOf(err)}`);
			if (importAccepted) {
				return { success: false, safeToUnlockSource: false, error: errMsg };
			}
			if (this.requestQueue.admissionError) {
				transfer.timingPendingRecovery = true;
				return {success: false, safeToUnlockSource: false, error: this.requestQueue.admissionError};
			}
			if (dispatchAttempted && !isInstanceRouteRejection(err)) {
				const transmissionMs = this.txLogger.endPhase(transferId, "transmission");
				this.enterAwaitingValidation(transfer, transferId);
				this.txLogger.logTransactionEvent(transferId, "import_delivery_uncertain",
					`Import delivery unconfirmed (${errMsg}); source protection retained pending validation`,
					{ error: errMsg, transmissionMs });
				return { success: true, transferId, message: `Transfer initiated (delivery unconfirmed; awaiting validation): ${transferId}` };
			}
			return this.handleImportFailure(transferId, errMsg, this.txLogger.endPhase(transferId, "transmission"));
		}
	}

	async handleImportFailure(transferId: string, error: string, transmissionMs: number) {
		const pending = this.settlingTransfers.get(transferId);
		if (pending) { await pending; return {success: false, error}; }
		const work = Promise.resolve().then(() => this.handleImportFailureMeasured(transferId, error, transmissionMs));
		this.settlingTransfers.set(transferId, work);
		try { await work; } finally { this.settlingTransfers.delete(transferId); }
		return {success: false, error};
	}

	private async handleImportFailureMeasured(transferId: string, error: string, transmissionMs: number) {
		const transfer = this.plugin.activeTransfers.get(transferId);
		if (!transfer) return;

		transfer.timingPendingRecovery = true;
		transfer.status = "preparing";
		transfer.error = error || "Import failed";
		transfer.sourceExportId ||= parseCanonicalTransferId(transferId)?.sourceJobId || transferId;
		this.interruptedSources.add(transferId);
		this.txLogger.logTransactionEvent(transferId, "import_failed",
			`Import failed: ${error}`, { error, transmissionMs });
		await this.requestQueue.cancelHandoff(makeCanonicalTransferId(transfer.sourceInstanceId, transfer.sourceExportId), transfer.targetInstanceId, transferId);
		await this.markPendingRollback(transferId, { reason: transfer.error ?? "Import failed" });
		await this.reconcileInterruptedSourceMeasured(transfer);
		if (!transfer.timingPendingRecovery && this.plugin.pendingTransfers?.has(transferId)) {
			await this.plugin.removePendingTransfer(transferId);
		}
	}

	private async recordPendingIntent(intent: PendingTransferIntent): Promise<void> {
		if (this.plugin.pendingStore) {
			await this.plugin.pendingStore.recordAndPersist(intent);
			return;
		}
		this.plugin.persistPendingTransfer(intent, true);
		try {
			await this.plugin.persistPendingTransfers(intent.transferId);
		} catch (err: unknown) {
			this.plugin.pendingTransfers?.delete(intent.transferId);
			this.plugin.clusterPauseHoldsChanged?.();
			throw err;
		}
	}

	private async markPendingRollback(
		transferId: string,
		details: { reason?: string; validation?: PendingTransferIntent["rollbackValidation"] } = {},
	): Promise<boolean> {
		if (this.plugin.pendingStore) {
			return this.plugin.pendingStore.markRollback(transferId, details);
		}
		const intent = this.plugin.pendingTransfers?.get(transferId);
		if (!intent) return false;
		intent.rollbackPending = true;
		if (details.reason !== undefined) intent.rollbackReason = details.reason;
		if (details.validation !== undefined) intent.rollbackValidation = details.validation;
		await this.plugin.persistPendingTransfers(transferId);
		return true;
	}

	private pendingIntentFor(transfer: ActiveTransfer, transferId: string): PendingTransferIntent {
		return {
			transferId,
			sourceExportId: transfer.sourceExportId,
			sourceInstanceId: transfer.sourceInstanceId,
			sourcePlatformIndex: transfer.platformIndex,
			sourcePlatformName: transfer.platformName,
			forceName: transfer.forceName || "player",
			targetInstanceId: Number(transfer.targetInstanceId),
			startedAt: transfer.startedAt,
			exportId: transfer.exportId ?? null,
			...(transfer.lineage ? { lineage: transfer.lineage, lineageGeneration: transfer.lineageGeneration ?? null } : {}),
		};
	}

	enterAwaitingValidation(transfer: ActiveTransfer, transferId: string) {
		this.txLogger.startPhase(transferId, "validation");
		transfer.status = "awaiting_validation";
		this.scheduleValidationTimeout(transferId);
		this.updateTransfer(transfer);
	}

	getValidationTimeoutMs(): number {
		let raw: unknown;
		try {
			raw = this.plugin.controller.config?.get("surface_export.transfer_validation_timeout_seconds");
		} catch (err: unknown) {
			this.logger.error(
				`Reading surface_export.transfer_validation_timeout_seconds threw (${getErrorMessage(err)}) — `
				+ `using the default ${DEFAULT_VALIDATION_TIMEOUT_SECONDS}s`);
			return DEFAULT_VALIDATION_TIMEOUT_SECONDS * 1000;
		}
		const seconds = Number(raw);
		if (!Number.isFinite(seconds) || seconds <= 0) {
			if (raw !== undefined && raw !== null) {
				this.logger.warn(
					`surface_export.transfer_validation_timeout_seconds=${String(raw)} is not a positive `
					+ `number — using the default ${DEFAULT_VALIDATION_TIMEOUT_SECONDS}s`);
			}
			return DEFAULT_VALIDATION_TIMEOUT_SECONDS * 1000;
		}
		const floored = Math.floor(seconds);
		const clamped = Math.min(MAX_VALIDATION_TIMEOUT_SECONDS, Math.max(MIN_VALIDATION_TIMEOUT_SECONDS, floored));
		if (clamped !== floored) {
			this.logger.warn(
				`surface_export.transfer_validation_timeout_seconds=${String(raw)} is outside `
				+ `[${MIN_VALIDATION_TIMEOUT_SECONDS}, ${MAX_VALIDATION_TIMEOUT_SECONDS}] — using ${clamped}s for status observation`);
		}
		return clamped * 1000;
	}

	scheduleValidationTimeout(transferId: string) {
		const transfer = this.plugin.activeTransfers.get(transferId);
		if (!transfer) return;
		const timeoutMs = this.getValidationTimeoutMs();
		transfer.armedValidationTimeoutMs = timeoutMs;
		this.observationDue.set(transferId, performance.now() + timeoutMs);

		transfer.validationTimeout = setTimeout(async () => {
			const current = this.plugin.activeTransfers.get(transferId);
			if (!current || current.status !== "awaiting_validation") return;

			current.validationTimeout = null;
			this.observationDue.set(transferId, performance.now());
			await this.observeInBackground();
		}, timeoutMs);
		transfer.validationTimeout.unref?.();
	}

	private async observeInBackground() {
		try {
			await this.observeJobs();
			this.failures.worked("observe");
		} catch (error) {
			if (this.failures.isNew("observe", error)) this.logger.error(`Job observation failed: ${stackOf(error)}`);
		}
	}

	async observeJobs(): Promise<void> {
		for (const id of this.exportReads.keys()) {
			const transfer = this.plugin.activeTransfers.get(id);
			if (!transfer || !isSourceJobPending(transfer.status)) this.exportReads.delete(id);
		}
		if (this.stopped) return;
		const groups = new Map<number, ActiveTransfer[]>();
		for (const transfer of this.plugin.activeTransfers.values()) {
			if (this.restoredExports.has(transfer.transferId) && transfer.sourceExportId
				&& isSourceJobPending(transfer.status)) {
				const id = makeCanonicalTransferId(transfer.sourceInstanceId, transfer.sourceExportId);
				const stored = this.plugin.platformStorage.get(id);
				if (stored?.exportId === id && stored.instanceId === transfer.sourceInstanceId
					&& stored.sourceExportId === transfer.sourceExportId) {
					await this.completeStoredExport(transfer, stored, true);
				}
			}
			const observingSource = isSourceJobPending(transfer.status);
			if (!observingSource && !isDestinationJobPending(transfer.status)) {
				this.observationDue.delete(transfer.transferId);
				this.observer.forget(transfer.transferId);
				continue;
			}
			if (!this.observationDue.has(transfer.transferId)) this.observationDue.set(transfer.transferId, performance.now() + this.getValidationTimeoutMs());
			if (performance.now() < this.observationDue.get(transfer.transferId)!) continue;
			const instanceId = observingSource ? transfer.sourceInstanceId : transfer.targetInstanceId;
			const group = groups.get(instanceId) || [];
			group.push(transfer);
			groups.set(instanceId, group);
		}
		await Promise.all([...groups].map(async ([instanceId, transfers]) => {
			let batch: JobStatusBatch;
			let requested: import("../../shared/job-status.js").JobReference[] | undefined;
			try {
				const response = await this.observer.poll(instanceId, transfers.map(t => isSourceJobPending(t.status)
					? (t.sourceExportId ? {jobId: t.sourceExportId} : {operationId: t.transferId})
					: {operationId: t.transferId, jobId: t.destinationJobId}));
				if (!response) return;
				batch = response;
				requested = response.requested;
			} catch (error) {
				batch = {version: 1, epoch: "", observedTick: 0, jobs: transfers.map(t => ({jobId: t.sourceExportId || undefined, operationId: t.transferId, state: "unavailable", error: getErrorMessage(error)}))};
			}
			for (const transfer of transfers) {
				if (requested && !requested.some(ref => ref.operationId === transfer.transferId
					|| (ref.jobId && ref.jobId === transfer.sourceExportId))) continue;
				if (this.plugin.activeTransfers.get(transfer.transferId) !== transfer || !isJobObservationPending(transfer.status)) continue;
				const status = batch.jobs.find(job => isSourceJobPending(transfer.status)
					? (transfer.sourceExportId ? job.jobId === transfer.sourceExportId : job.operationId === transfer.transferId)
					: job.operationId === transfer.transferId) || {state: "unavailable" as const};
				if (isSourceJobPending(transfer.status) && !transfer.sourceExportId
					&& status.jobId && status.operationId === transfer.transferId && status.state !== "unavailable") {
					transfer.sourceExportId = status.jobId;
					await this.txLogger.persistTransactionLog(transfer.transferId);
				}
				if (this.interruptedSources.has(transfer.transferId) && transfer.sourceExportId
					&& ["completed", "failed"].includes(status.state)) {
					await this.reconcileInterruptedSource(transfer);
					continue;
				}
				const observation = this.observer.observe(transfer.transferId, {...status, epoch: batch.epoch}, this.getValidationTimeoutMs());
				if (JSON.stringify(transfer.jobObservation) !== JSON.stringify(observation)) {
					transfer.jobObservation = observation;
					this.updateTransfer(transfer);
				}
				const report = status.completion ? readImportReport(status.completion, instanceId) : null;
				if (isSourceJobPending(transfer.status) && transfer.sourceExportId && status.state === "completed") {
					await this.recoverExportArtifact(transfer, batch.epoch);
				}
				if (this.restoredExports.has(transfer.transferId) && status.state === "failed") {
					transfer.status = "failed";
					transfer.failedAt = Date.now();
					transfer.error = status.error || "Source export job failed";
					this.txLogger.logTransactionEvent(transfer.transferId, "export_failed", "Source export failure confirmed after controller restart", {error: transfer.error});
					this.updateTransfer(transfer);
					await this.txLogger.persistTransactionLog(transfer.transferId);
					this.restoredExports.delete(transfer.transferId);
				} else if (transfer.operationType === "transfer" && report?.kind === "transfer" && report.hasVerdict
					&& report.event.transferId === transfer.transferId && report.event.sourceInstanceId === transfer.sourceInstanceId) {
					await this.handleTransferValidation(new this.messages.TransferValidationEvent(report.event));
				} else if (transfer.operationType === "import" && report?.kind === "upload" && report.event.operationId === transfer.transferId) {
					await this.plugin.handleImportOperationCompleteEvent(new this.messages.ImportOperationCompleteEvent(report.event));
				}
			}
		}));
	}

	/**
	 * An administrator closes an upload that waits for a result nobody has any more. Without its result the
	 * server would stay reserved for good. A transfer is never closed this way: its ships stay protected.
	 */
	async closeUnknownUpload(operationId: string): Promise<SimpleResponse> {
		const refuse = (error: string) => ({ success: false, error });
		const arrived = "The result of this import arrived in the meantime. Refresh the page to see it.";
		const upload = this.plugin.activeTransfers.get(operationId);
		const open = () => this.plugin.activeTransfers.get(operationId) === upload && upload?.status === "awaiting_completion";
		if (upload && upload.operationType !== "import") return refuse("Only an import can be closed without its result. A transfer keeps its ships protected until the result is known.");
		if (!upload || !open()) return refuse("This import is no longer open. Refresh the page to see its state.");

		const server = this.plugin.controller.instances.get(upload.targetInstanceId);
		if (server && !server.isDeleted) {
			let job: JobStatus | undefined;
			try {
				if (!this.plugin.isInstanceOnline(upload.targetInstanceId)) throw new Error("the server is offline");
				const batch: JobStatusBatch = await this.plugin.controller.sendTo({ instanceId: upload.targetInstanceId },
					new this.messages.JobsStatusRequest([{ operationId, jobId: upload.destinationJobId }]));
				job = batch.version === 1 && batch.epoch ? batch.jobs.find(entry => entry.operationId === operationId) : undefined;
				if (!job) throw new Error("the answer does not name this import");
			} catch (error) {
				this.logger.warn(`Import ${operationId} was not closed: ${getErrorMessage(error)}`);
				return refuse("The server of this import could not be asked for the result. Start the server, then try again.");
			}
			if (!open()) return refuse(arrived);
			const report = job.completion ? readImportReport(job.completion, upload.targetInstanceId) : null;
			if (report?.kind === "upload" && report.event.operationId === operationId) {
				await this.plugin.handleImportOperationCompleteEvent(new this.messages.ImportOperationCompleteEvent(report.event));
				return refuse("The server still had the result of this import. Refresh the page to see it.");
			}
			if (!["unavailable", "completed", "failed"].includes(job.state) || ["upload receiving", "upload admitting"].includes(job.phase ?? "")) {
				return refuse("The server is still working on this import. Wait for its result.");
			}
		}

		upload.status = "unknown";
		upload.error = "An administrator closed this import. Its server no longer has the result, so it is unknown whether the ship arrived.";
		delete upload.jobObservation;
		this.txLogger.logTransactionEvent(operationId, "import_closed_unknown", upload.error, {});
		await this.txLogger.persistTransactionLog(operationId);
		// A late report during the save has already recorded the real result.
		if (upload.status !== "unknown") return refuse(arrived);
		// Only an open upload reserves its server. The history keeps this one.
		this.plugin.activeTransfers.delete(operationId);
		this.observationDue.delete(operationId);
		this.observer.forget(operationId);
		this.updateTransfer(upload);
		return { success: true };
	}

	private async reconcileInterruptedSource(transfer: ActiveTransfer): Promise<void> {
		const pending = this.settlingTransfers.get(transfer.transferId);
		if (pending) return pending;
		const work = this.reconcileInterruptedSourceMeasured(transfer);
		this.settlingTransfers.set(transfer.transferId, work);
		try { await work; } finally { this.settlingTransfers.delete(transfer.transferId); }
	}

	private async reconcileInterruptedSourceMeasured(transfer: ActiveTransfer) {
		if (this.requestQueue.admissionError) return;
		const canonical = makeCanonicalTransferId(transfer.sourceInstanceId, transfer.sourceExportId!);
		const binding = this.requestQueue.handoffs.get(canonical);
		if (this.startingTransfers.has(canonical) && binding?.cancelledBy !== transfer.transferId) return;
		if (binding && binding.cancelledBy !== transfer.transferId) {
			const tracked = this.plugin.activeTransfers.get(canonical);
			if (!tracked || tracked === transfer) return;
			transfer.error = `Admission continued as ${canonical}; inspect that transfer for its outcome`;
		} else {
			if (!binding) await this.requestQueue.claimHandoff(canonical, transfer.targetInstanceId, transfer.transferId);
			const error = await this.tryUnlockSource(transfer.transferId, transfer);
			if (error) {
				transfer.jobObservation = {state: "unavailable", message: "Source cleanup needs attention", reason: error};
				this.updateTransfer(transfer);
				await this.txLogger.persistTransactionLog(transfer.transferId);
				return;
			}
			transfer.error = "Transfer stopped before import admission. Source export resolved and unlocked; submit a new transfer.";
		}
		transfer.status = "failed";
		transfer.failedAt = Date.now();
		transfer.timingPendingRecovery = false;
		transfer.awaitingLateVerdict = false;
		delete transfer.jobObservation;
		this.interruptedSources.delete(transfer.transferId);
		this.txLogger.logTransactionEvent(transfer.transferId, "admission_reconciled", transfer.error, {canonicalTransferId: canonical});
		this.updateTransfer(transfer);
		await this.txLogger.persistTransactionLog(transfer.transferId);
	}


	async handleTransferValidation(event: TransferValidationEvent): Promise<void> {
		const inFlight = this.settlingTransfers.get(event.transferId);
		if (inFlight) {
			await inFlight;
			if (this.plugin.activeTransfers.get(event.transferId)?.awaitingLateVerdict) return this.handleTransferValidation(event);
			return;
		}
		const settling = timingContext.run(this.txLogger.clock(event.transferId), () =>
			timed("Destination verdict handling", "inclusive", () => this.handleTransferValidationMeasured(event)));
		this.settlingTransfers.set(event.transferId, settling);
		try { await settling; }
		finally { this.settlingTransfers.delete(event.transferId); }
	}

	private async handleTransferValidationMeasured(event: TransferValidationEvent) {
		const settled = this.plugin.activeTransfers.get(event.transferId);
		const openTransfersUnknown = unreadableFile(this.plugin, "openTransfers");
		if (settled && openTransfersUnknown && (settled.awaitingLateVerdict || settled.status === "awaiting_validation")) {
			// Without its saved entry a verdict can neither delete nor release. The destination keeps it, and the controller asks again after the repair.
			if (settled.error === openTransfersUnknown) return;
			settled.error = openTransfersUnknown;
			this.logger.warn(`Transfer ${event.transferId} waits with both platforms protected: ${openTransfersUnknown}`);
			this.updateTransfer(settled);
			return;
		}
		if (settled?.awaitingLateVerdict) {
			settled.awaitingLateVerdict = false;
			settled.status = "awaiting_validation";
		}
		if (settled && settled.status !== "awaiting_validation") {
			const verdict = event.success ? "SUCCESS" : "FAILURE";
			const priorStatus = settled.status;
			let disposition = "Record unchanged.";
			if (event.success && priorStatus === "failed") {
				settled.status = "cleanup_failed";
				settled.error = [settled.error, "late import SUCCESS after rollback: verify destination cleanup before retrying"]
					.filter(Boolean).join("; ");
				this.updateTransfer(settled);
				disposition = "Source rollback was already acknowledged. The destination may retain a copy; "
					+ "cleanup_failed prevents another import until its identity and cleanup are verified.";
			} else if (!event.success && priorStatus === "failed" && event.validation?.cleanup_failed) {
				settled.status = "cleanup_failed";
				settled.validationResult = event.validation;
				settled.error = [settled.error,
					`late FAILURE reported the destination discard itself failed (${String(event.validation.cleanup_error || "no reason given")}) — an orphan copy remains on the target; remove it before retrying`]
					.filter(Boolean).join("; ");
				this.updateTransfer(settled);
				disposition = "The destination's own discard FAILED — an orphan copy remains on the "
					+ "target; the transfer is re-marked cleanup_failed so retries are refused until it "
					+ "is removed.";
			}
			this.txLogger.logTransactionEvent(event.transferId, "validation_after_settle",
				`Late validation ${verdict} arrived after this transfer settled as '${priorStatus}' — `
				+ `no source delete, no rollback. ${disposition}`,
				{ lateVerdictSuccess: event.success, settledStatus: priorStatus, newStatus: settled.status, validation: event.validation ?? null });
			this.logger.warn(
				`Late validation ${verdict} for settled transfer ${event.transferId} `
				+ `(status=${priorStatus}${settled.status !== priorStatus ? ` → ${settled.status}` : ""}) — refused by the status guard`);
			await this.txLogger.persistTransactionLog(event.transferId);
			return;
		}

		const validationMs = this.txLogger.endPhase(event.transferId, "validation");
		const importMetrics = buildImportMetrics(event.metrics);

		this.txLogger.logTransactionEvent(event.transferId, "validation_received",
			`Validation: ${event.success ? "SUCCESS" : "FAILED"}`, {
				success: event.success, validation: event.validation, validationMs, importMetrics,
			});

		const transfer = this.plugin.activeTransfers.get(event.transferId);
		if (!transfer) {
			this.logger.warn(`Validation for unknown transfer: ${event.transferId}`);
			return;
		}
		delete transfer.jobObservation;

		if (importMetrics) transfer.importMetrics = importMetrics;
		transfer.validationResult = event.validation || null;
		transfer.failedStage = event.validation?.failedStage ?? null;

		if (transfer.validationTimeout) {
			clearTimeout(transfer.validationTimeout);
			transfer.validationTimeout = null;
		}

		try {
			const outcome: { sourceResolved: boolean; arrivalName?: string; current?: () => boolean } = event.success
				? await this.handleValidationSuccess(event.transferId, transfer)
				: await this.handleValidationFailure(event.transferId, transfer, event.validation);
			if (outcome.sourceResolved) {
				await this.plugin.removePendingTransfer(event.transferId, outcome.arrivalName, outcome.current);
			}
			this.pruneOldTransfers();
		} catch (err: unknown) {
			const errMsg = getErrorMessage(err);
			this.logger.error(`Error handling validation: ${stackOf(err)}`);
			transfer.status = "error";
			transfer.error = errMsg;
			this.updateTransfer(transfer);
		}
	}

	async handleValidationSuccess(transferId: string, transfer: ActiveTransfer) {
		if (this.plugin.pendingTransfers?.get(transferId)?.rollbackPending) {
			this.logger.error(`Transfer ${transferId} was rejected; its source rollback, not the destination, decides its recovery`);
			return { sourceResolved: false };
		}
		this.txLogger.startPhase(transferId, "cleanup");
		const failed = async (error: string) => {
			this.txLogger.endPhase(transferId, "cleanup");
			if (transfer.status === "cleanup_failed" && transfer.error === error) return { sourceResolved: false };
			transfer.status = "cleanup_failed";
			transfer.error = error;
			transfer.completedAt = Date.now();
			this.txLogger.logTransactionEvent(transferId, "cleanup_failed", error);
			this.updateTransfer(transfer);
			await this.txLogger.persistTransactionLog(transferId);
			return { sourceResolved: false };
		};
		const rollbackBeforeDelete = async (reason: string) => {
			const sourceJobId = transfer.sourceExportId || parseCanonicalTransferId(transferId)?.sourceJobId;
			if (!sourceJobId) return failed(`${reason}; the source job identity is unavailable, so both copies remain protected`);
			const source = await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: transfer.sourceInstanceId },
				new this.messages.GetSourceTransferLockStateRequest({ transferId: sourceJobId, platformIndex: transfer.platformIndex,
					platformName: transfer.platformName, forceName: transfer.forceName || "player" }),
			)) as { state?: string } | undefined;
			if (source?.state !== "pre_commit") {
				return failed(`${reason}; the source is not provably undeleted (${source?.state ?? "no state"}), so both copies remain protected`);
			}
			const discarded = await discardDestinationHold(this.plugin, this.messages, transfer.targetInstanceId, transferId);
			switch (discarded.kind) {
				case "discarded": break;
				case "refused": return failed(`${reason}; destination hold discard not confirmed: ${discarded.error}`);
				case "unavailable": return failed(`Transfer gate response unavailable: ${discarded.error}`);
				default: return discarded satisfies never;
			}
			this.txLogger.endPhase(transferId, "cleanup");
			this.txLogger.logTransactionEvent(transferId, "lineage_rollback", `${reason}. The destination hold was discarded before any source deletion.`, {});
			return this.handleValidationFailure(transferId, transfer, { itemCountMatch: true, fluidCountMatch: true, mismatchDetails: reason });
		};
		try {
			await this.plugin.persistPendingTransfers(transferId);
			const verified = await verifyDestinationHold(this.plugin, this.messages, transfer.targetInstanceId, transferId);
			switch (verified.kind) {
				case "verified": break;
				case "no_hold":
					if (transfer.awaitingLateVerdict) {
						this.txLogger.endPhase(transferId, "cleanup");
						return { sourceResolved: false, destinationHoldMissing: true };
					}
					return failed(`Destination hold not confirmed: ${verified.error}`);
				case "refused":
					if (transfer.awaitingLateVerdict) {
						this.txLogger.endPhase(transferId, "cleanup");
						return { sourceResolved: false };
					}
					return failed(`Destination hold not confirmed: ${verified.error}`);
				case "unavailable":
					if (transfer.awaitingLateVerdict) {
						this.txLogger.endPhase(transferId, "cleanup");
						transfer.jobObservation = { state: "unavailable", message: "Status unavailable", reason: verified.error };
						this.updateTransfer(transfer);
						return { sourceResolved: false };
					}
					return failed(`Transfer gate response unavailable: ${verified.error}`);
				default:
					return verified satisfies never;
			}
			transfer.awaitingLateVerdict = false;
			const intent = this.plugin.pendingTransfers?.get(transferId) ?? transfer;
			const plan = lineageCommitPlan(intent, verified);
			if (plan.kind === "refused") return rollbackBeforeDelete(plan.error);
			if (verified.localCopy) {
				return rollbackBeforeDelete("The destination already has another copy of this platform; resolve the quarantined copy first");
			}
			const commit = plan.kind === "lineage" ? {
				lineage: plan.lineage, transferId, sourceInstanceId: transfer.sourceInstanceId, targetInstanceId: transfer.targetInstanceId,
				fromGeneration: plan.fromGeneration, toGeneration: plan.toGeneration,
				platformName: transfer.platformName, forceName: transfer.forceName || "player",
			} : null;
			if (commit) {
				const refusal = unreadableFile(this.plugin, "platformHistories") ?? this.plugin.lineageRegistry.precheckTransfer(commit);
				if (refusal) return rollbackBeforeDelete(`Lineage registry refused this transfer: ${refusal}`);
			}

			const deleteResponse = await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: transfer.sourceInstanceId },
				new this.messages.DeleteSourcePlatformRequest({
					platformIndex: transfer.platformIndex,
					platformName: transfer.platformName,
					forceName: transfer.forceName,
					exportId: transfer.sourceExportId ?? transfer.exportId ?? null,
				}),
			));

			if (deleteResponse.success) {
				const replayed = (deleteResponse as { passengers?: unknown }).passengers;
				if (Array.isArray(replayed)) transfer.passengers = replayed as PassengerManifestEntry[];
				if (commit) {
					try { await this.plugin.lineageRegistry.commitTransfer(commit); }
					catch (error) {
						const what = `platform history of ${transferId}`;
						if (this.failures.isNew(what, error)) this.logger.error(`The ${what} was not saved: ${stackOf(error)}`);
						return failed(typeof (error as { code?: unknown }).code === "string"
							? `The original was deleted and the arrived ship still waits. ${fileProblemText("platformHistories", "unsaved")}`
							: `Source deleted; lineage registry not updated: ${getErrorMessage(error)}`);
					}
				}
				const current = watchDestination(this.plugin.controller, transfer.targetInstanceId);
				const activated = await activateDestinationHold(this.plugin, this.messages, transfer.targetInstanceId, transferId, transfer.passengers);
				switch (activated.kind) {
					case "activated": break;
					case "refused": return failed(`Source deleted; destination activation not confirmed: ${activated.error}`);
					case "unavailable": return failed(`Transfer gate response unavailable: ${activated.error}`);
					default: return activated satisfies never;
				}
				const cleanupMs = this.txLogger.endPhase(transferId, "cleanup");
				if (activated.warnings) this.txLogger.addArrivalWarnings(transfer, activated.warnings);
				transfer.status = "completed";
				transfer.timingPendingRecovery = false;
				transfer.awaitingLateVerdict = false;
				transfer.error = null;
				transfer.completedAt = Date.now();
				const durationMs = this.txLogger.getObservedDuration(transfer);
				this.txLogger.logTransactionEvent(transferId, "transfer_completed",
					"Transfer completed", {
						durationMs, cleanupMs,
						phases: this.txLogger.buildPhaseSummary(transfer),
					});
				this.updateTransfer(transfer);
				await this.txLogger.persistTransactionLog(transferId);
				await this.plugin.persistStorage();
				this.subscriptions.queueTreeBroadcast(transfer.forceName || "player");
				return { sourceResolved: true, arrivalName: activated.arrivalName, current };
			}
			return failed(`Source deletion not confirmed; destination remains held: ${deleteResponse.error}`);
		} catch (error) {
			if (transfer.awaitingLateVerdict) {
				this.txLogger.endPhase(transferId, "cleanup");
				transfer.jobObservation = {state: "unavailable", message: "Status unavailable", reason: getErrorMessage(error)};
				this.updateTransfer(transfer);
				return {sourceResolved: false};
			}
			// A lost reply cannot authorize destination activation or destructive rollback.
			return failed(`Transfer gate response unavailable: ${getErrorMessage(error)}`);
		}
	}

	async handleValidationFailure(transferId: string, transfer: ActiveTransfer, validation: ValidationResult | undefined) {
		const errorMsg = validation?.mismatchDetails || "Unknown error";
		const destinationCleanupError = validation?.cleanup_failed
			? String(validation.cleanup_error || "destination discard failed")
			: null;
		this.txLogger.logTransactionEvent(transferId, "validation_failed",
			`Validation failed: ${errorMsg}`, { validation });

		// Record the verdict before releasing the source. A crash before removing
		// the intent must resume a rollback even when the destination is offline.
		const rollbackValidation = validation
			? {
				itemCountMatch: validation.itemCountMatch,
				fluidCountMatch: validation.fluidCountMatch,
				failedStage: validation.failedStage,
				mismatchDetails: validation.mismatchDetails,
				cleanup_failed: validation.cleanup_failed,
				cleanup_error: validation.cleanup_error,
			}
			: undefined;
		await this.markPendingRollback(transferId, { validation: rollbackValidation });
		const rollbackError = await this.tryUnlockSource(transferId, transfer);
		if (!rollbackError && !destinationCleanupError) transfer.timingPendingRecovery = false;

		transfer.status = destinationCleanupError ? "cleanup_failed" : "failed";
		transfer.error = [errorMsg, rollbackError, destinationCleanupError].filter(Boolean).join("; ");
		await this.broadcastTransferAbort(transfer, transfer.error);
		transfer.completedAt = Date.now();
		this.txLogger.logTransactionEvent(transferId, "transfer_failed",
			"Transfer failed", {
				durationMs: this.txLogger.getObservedDuration(transfer),
				error: transfer.error,
				destinationCleanupError,
			});
		this.updateTransfer(transfer);
		await this.txLogger.persistTransactionLog(transferId);
		return { sourceResolved: !rollbackError };
	}

	private async reconcileAbsentDestination(intent: PendingTransferIntent, transfer: ActiveTransfer): Promise<{ sourceResolved: boolean }> {
		const transferId = intent.transferId;
		if (this.stopped || this.startingTransfers.has(transferId)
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
			this.logger.warn(`Destination absence check for ${transferId} could not complete; protection retained: ${getErrorMessage(error)}`);
			return { sourceResolved: false };
		}

		if (this.stopped || this.startingTransfers.has(transferId)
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
		await this.markPendingRollback(transferId, { reason });
		transfer.error = reason;
		transfer.failedAt = Date.now();
		this.txLogger.logTransactionEvent(transferId, "destination_absent_rollback", reason, {
			sourceState: sourceState.state,
			destinationEpoch,
		});
		return this.recoverRollback(intent, transfer);
	}

	private async recoverRollback(intent: PendingTransferIntent, transfer: ActiveTransfer): Promise<{ sourceResolved: boolean }> {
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
			this.txLogger.logTransactionEvent(transferId, "rollback_resolved",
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
		const error = await this.tryUnlockSource(transferId, transfer);
		if (!error) return this.settleRollback(transferId, transfer);
		const delayMs = Math.min(retry ? retry.delayMs * 2 : ROLLBACK_RETRY_INITIAL_MS, ROLLBACK_RETRY_MAX_MS);
		this.rollbackRetries.set(transferId, { dueAt: performance.now() + delayMs, delayMs });
		return this.rollbackWaiting(transferId, transfer, `Source unlock refused: ${error}`);
	}

	private async querySourceLockState(transfer: Pick<ActiveTransfer, "sourceInstanceId" | "platformIndex" | "platformName" | "forceName">, sourceJobId: string): Promise<SourceTransferLockStateResponse> {
		try {
			return normalizeSourceTransferLockState(await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: transfer.sourceInstanceId },
				new this.messages.GetSourceTransferLockStateRequest({ transferId: sourceJobId, platformIndex: transfer.platformIndex,
					platformName: transfer.platformName, forceName: transfer.forceName || "player" }))));
		} catch (error) {
			return { state: "unknown/offline", transferId: sourceJobId, error: getErrorMessage(error) };
		}
	}

	private async rollbackWaiting(transferId: string, transfer: ActiveTransfer, reason: string) {
		const observation = { state: "unavailable" as const, message: "Source rollback needs attention", reason };
		if (JSON.stringify(transfer.jobObservation) !== JSON.stringify(observation)) {
			transfer.jobObservation = observation;
			this.updateTransfer(transfer);
			await this.txLogger.persistTransactionLog(transferId);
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
		this.updateTransfer(transfer);
		await this.txLogger.persistTransactionLog(transferId);
		this.pruneOldTransfers();
		return { sourceResolved: true };
	}

	pruneOldTransfers() {
		if (this.plugin.activeTransfers.size <= 100) return;
		const sorted = [...this.plugin.activeTransfers.entries()].filter(([id, transfer]) =>
			["completed", "failed", "error"].includes(transfer.status) && !transfer.timingPendingRecovery
			&& !transfer.awaitingLateVerdict && !this.plugin.pendingTransfers?.has(id)
			&& !transfer.validationResult?.cleanup_failed);
		sorted.sort((a, b) => (b[1].startedAt || 0) - (a[1].startedAt || 0));
		for (let i = 100; i < sorted.length; i++) {
			this.plugin.activeTransfers.delete(sorted[i][0]);
			this.observationDue.delete(sorted[i][0]);
			this.observer.forget(sorted[i][0]);
		}
	}


	handleStartPlatformTransferRequest(request: QueuedTransferRequest): Promise<TransferStartResult> {
		return this.admission.admit(request);
	}

	private async runQueuedRequest(entry: QueueEntry) {
		const clock = this.admission.release(entry.id);
		// The root began at admission. Queue wait uses the same monotonic clock, independent of game ticks.
		this.txLogger.logTransactionEvent(entry.id, "queue_released", "Source and destination reserved; preparing export", {});
		this.updateTransfer(entry.operation);
		try {
			const result = await timingContext.run(clock, () => this.handleStartPlatformTransferRequestMeasured(entry.request, entry.id));
			if (!result.success && !hasRecordedOutcome(entry.operation.status)) {
				// A canonical operation with no terminal result may already have reached the destination.
				// Keep its reservation until recovery is resolved; an exception is not a cleanup acknowledgement.
				if (entry.operation.transferId !== entry.id) entry.operation.timingPendingRecovery = true;
				entry.operation.status = entry.operation.timingPendingRecovery
					? (this.interruptedSources.has(entry.operation.transferId) ? "preparing" : "cleanup_failed") : "failed";
				entry.operation.error = result.error || "Transfer request failed";
				if (!entry.operation.timingPendingRecovery) entry.operation.failedAt = Date.now();
				this.txLogger.logTransactionEvent(entry.operation.transferId, "transfer_failed", entry.operation.error, {});
				this.updateTransfer(entry.operation);
				await this.txLogger.persistTransactionLog(entry.operation.transferId);
			}
		} catch (error) {
			if (entry.operation.transferId !== entry.id) entry.operation.timingPendingRecovery = true;
			entry.operation.status = this.interruptedSources.has(entry.operation.transferId) ? "preparing" : "error";
			this.logger.error(`Transfer ${entry.id} stopped: ${stackOf(error)}`);
			entry.operation.error = shownError(error);
			if (!entry.operation.timingPendingRecovery) entry.operation.failedAt = Date.now();
			this.txLogger.logTransactionEvent(entry.operation.transferId, "queue_error", entry.operation.error, {});
			this.updateTransfer(entry.operation);
			await this.txLogger.persistTransactionLog(entry.operation.transferId);
		}
		await this.requestQueue.persist();
	}

	async handleStartPlatformTransferRequestMeasured(request: QueuedTransferRequest, observationId: string) {
		const sourceInstanceId = Number(request.sourceInstanceId);
		if (!Number.isInteger(sourceInstanceId)) {
			return { success: false, error: `Invalid source instance: ${request.sourceInstanceId}` };
		}
		const sourceInstance = this.plugin.controller.instances.get(sourceInstanceId);
		if (!sourceInstance || sourceInstance.isDeleted) {
			return { success: false, error: `Unknown source instance ${sourceInstanceId}` };
		}
		const resolvedTarget = this.plugin.platformTree.resolveTargetInstance(request.targetInstanceId);
		if (!resolvedTarget) {
			return { success: false, error: `Unknown target instance ${request.targetInstanceId}` };
		}
		if (resolvedTarget.id === sourceInstanceId) {
			return { success: false, error: "Source and destination instances must be different" };
		}
		const forceName = request.forceName || "player";
		const sourcePlatformIndex = Number(request.sourcePlatformIndex);
		if (!Number.isInteger(sourcePlatformIndex) || sourcePlatformIndex < 1) {
			return { success: false, error: `Invalid platform index ${request.sourcePlatformIndex}` };
		}

		if (!this.plugin.isInstanceOnline(resolvedTarget.id)) {
			const name = this.plugin.platformTree.resolveInstanceName(resolvedTarget.id);
			return { success: false, error:
				`Destination instance ${name ? `"${name}" ` : ""}(${resolvedTarget.id}) is offline — `
				+ "transfer refused before starting. Nothing was locked or exported; retry when the "
				+ "destination is running." };
		}
		for (const [instanceId, role] of [[sourceInstanceId, "source"], [resolvedTarget.id, "destination"]] as const) {
			const refusal = await this.plugin.autoPauseRefusal(instanceId, role);
			if (refusal) return { success: false, error: `${refusal} Nothing was locked or exported.` };
		}
		const unlinked = this.admission.linkRefusal(sourceInstanceId, resolvedTarget.id);
		if (unlinked) return { success: false, error: `${unlinked} Nothing was locked or exported.` };
		if (this.stopped || this.requestQueue.admissionError) {
			return { success: false, error: this.requestQueue.admissionError ?? "Controller stopped before export" };
		}

		let sourceJobId: string | undefined;
		let exportReplyReceived = false;
		try {
			const t0 = Date.now();
			const exportStart = performance.now();
			const exportResponse = await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: sourceInstanceId },
				new this.messages.ExportPlatformRequest({
					operationId: observationId,
					platformIndex: sourcePlatformIndex,
					platformUid: request.sourcePlatformUid,
					forceName,
					targetInstanceId: resolvedTarget.id,
				}),
			)) as SimpleResponse & { exportId?: string; admissionUncertain?: boolean };
			exportReplyReceived = true;
			const exportRequestMs = performance.now() - exportStart;
			if (!exportResponse || exportResponse.admissionUncertain || (exportResponse.success && !exportResponse.exportId)) {
				this.interruptedSources.add(observationId);
				const operation = this.plugin.activeTransfers.get(observationId);
				if (operation) {
					operation.timingPendingRecovery = true;
					operation.jobObservation = {state: "unavailable", message: "Status unavailable", reason: exportResponse?.error};
					await this.txLogger.persistTransactionLog(observationId);
				}
				return {success: true, message: "Source admission is unconfirmed; awaiting job status"};
			}
			if (!exportResponse?.success || !exportResponse.exportId) {
				return { success: false, error: exportResponse?.error || "Export failed" };
			}

			const t1 = performance.now();
			sourceJobId = exportResponse.exportId;
			const canonicalExportId = makeCanonicalTransferId(sourceInstanceId, exportResponse.exportId);
			const queued = this.plugin.activeTransfers.get(observationId);
			if (queued) {
				queued.sourceExportId = exportResponse.exportId;
				await this.txLogger.persistTransactionLog(observationId);
				await this.requestQueue.persist();
			}
			this.txLogger.bindObservation(observationId, canonicalExportId);
			await timed("Await artifact storage", "wait", () => this.waitForStoredExport(canonicalExportId));
			const waitForStoredMs = performance.now() - t1;

			const result = await this.transferPlatform(canonicalExportId, resolvedTarget.id, {
				requestExportAndLockMs: exportRequestMs,
				waitForControllerStoreMs: waitForStoredMs,
				controllerExportPrepTotalMs: exportRequestMs + waitForStoredMs,
			}, t0, request.targetPlanet ?? null);
			if (!result.success && result.safeToUnlockSource) {
				await this.requestQueue.claimHandoff(canonicalExportId, resolvedTarget.id, observationId);
				const rollbackError = await timed("Rollback unlock round trip", "round-trip", () => this.sendUnlockRequest(sourceInstanceId, sourcePlatformIndex, forceName, undefined, sourceJobId));
				if (rollbackError) {
					if (queued) { queued.timingPendingRecovery = true; this.interruptedSources.add(observationId); }
					this.logger.error(`Unlock after refused transfer of #${sourcePlatformIndex} failed: ${rollbackError}`);
					return { ...result, error: `${result.error}; rollback failed: ${rollbackError}`,
						exportId: canonicalExportId, sourceExportId: exportResponse.exportId };
				}
			}
			return { ...result, exportId: canonicalExportId, sourceExportId: exportResponse.exportId };
		} catch (err: unknown) {
			const errMsg = getErrorMessage(err);
			this.logger.error(`Error starting transfer (source instance ${sourceInstanceId}, platform #${sourcePlatformIndex}): ${stackOf(err)}`);
			if (sourceJobId || err instanceof JobObservationStopped || isSessionLostError(err) || (!exportReplyReceived && !isInstanceRouteRejection(err))) {
				const operation = this.plugin.activeTransfers.get(observationId)
					|| (sourceJobId ? this.plugin.activeTransfers.get(makeCanonicalTransferId(sourceInstanceId, sourceJobId)) : undefined);
				if (operation) {
					if (operation.transferId === observationId || !sourceJobId || !this.requestQueue.handoffs.has(makeCanonicalTransferId(sourceInstanceId, sourceJobId))) {
						operation.status = "preparing";
						this.interruptedSources.add(operation.transferId);
					}
					operation.jobObservation = {state: "unavailable", message: "Status unavailable", reason: shownError(err)};
					operation.timingPendingRecovery = true;
					this.updateTransfer(operation);
					await this.txLogger.persistTransactionLog(operation.transferId);
				}
				return {success: true, message: "Source status unavailable; protections retained"};
			}
			return { success: false, error: errMsg };
		}
	}

	private async sendUnlockRequest(sourceInstanceId: number, platformIndex: number, forceName: string, platformName?: string, sourceJobId?: string): Promise<string | null> {
		if (coercePlatformIndex(platformIndex) === null) return `invalid platformIndex: ${String(platformIndex)}`;
		try {
			const resp = await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: sourceInstanceId },
				new this.messages.UnlockSourcePlatformRequest({ platformIndex, platformName: platformName ?? null, forceName,
					operationId: sourceJobId ? makeCanonicalTransferId(sourceInstanceId, sourceJobId)
						: timingContext.getStore()?.operationId ?? timingContext.getStore()?.jobId }),
			));
			if (resp?.success) return null;
			const err = resp?.error || "Unknown unlock error";
			if (isBenignUnlockError(err)) return null;
			return err;
		} catch (err: unknown) {
			return getErrorMessage(err);
		}
	}

	async handleTransferPlatformRequest(request: { exportId: string; targetInstanceId: number; sourceInstanceId?: number | null; sourceExportId?: string | null }) {
		const resolved = this.plugin.platformTree.resolveTargetInstance(request.targetInstanceId);
		if (!resolved) {
			return { success: false, safeToUnlockSource: true, error: `Unknown instance ${request.targetInstanceId}` };
		}
		try {
			const exportId = this.plugin.platformStorage.get(request.exportId)
				? request.exportId
				: (request.sourceInstanceId && request.sourceExportId
					? makeCanonicalTransferId(Number(request.sourceInstanceId), request.sourceExportId)
					: request.exportId);
			return await this.transferPlatform(exportId, resolved.id);
		} catch (err: unknown) {
			this.logger.error(`Error transferring export ${request.exportId}: ${stackOf(err)}`);
			const fallbackExportId = request.sourceInstanceId && request.sourceExportId
				? makeCanonicalTransferId(Number(request.sourceInstanceId), request.sourceExportId)
				: request.exportId;
			const stored = this.plugin.platformStorage.get(request.exportId) || this.plugin.platformStorage.get(fallbackExportId);
			const force = String((stored?.exportData as { platform?: { force?: string } } | undefined)?.platform?.force || "player");
			if (stored && Number.isInteger(stored.platformIndex)) {
				const rollbackError = await timed("Rollback unlock round trip", "round-trip", () => this.sendUnlockRequest(stored.instanceId, stored.platformIndex as number, force, undefined,
					stored.sourceExportId || parseCanonicalTransferId(stored.exportId)?.sourceJobId));
				if (rollbackError) {
					this.logger.error(`Rollback unlock of source #${stored.platformIndex} ('${stored.platformName}') failed: ${rollbackError}`);
				}
			}
			return { success: false, error: shownError(err) };
		}
	}
}
