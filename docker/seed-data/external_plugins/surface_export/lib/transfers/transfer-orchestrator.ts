import { performance } from "node:perf_hooks";
import {
	buildPayloadMetrics,
	DEFAULT_VALIDATION_TIMEOUT_SECONDS,
	getErrorMessage,
	isSessionLostError,
	makeCanonicalTransferId,
	parseCanonicalTransferId,
} from "../../helpers.js";
import { hasRecordedOutcome } from "../../shared/operation-lifecycle.js";
import type { SimpleResponse, TransferValidationEvent, ValidationResult } from "../../messages.js";
import type { ActiveTransfer, IControllerPlugin, PendingTransferIntent, StoredExport } from "../common/controller-types.js";
import { stackOf } from "../common/failure-log.js";
import { isInstanceRouteRejection } from "../common/request-errors.js";
import { timed, timedSync, timingContext } from "../history/timing.js";
import { isGeneration, isLineage } from "../lineage/lineage-registry.js";
import { unreadableFile } from "../storage/controller-files.js";
import { createOperationRecord } from "./operation-record.js";
import { TransferAdmission, type TransferStartResult } from "./transfer-admission.js";
import { JobObservationStopped, mergeExportMetrics, TransferJobMonitor } from "./transfer-job-monitor.js";
import { adoptQueueHistory, restoreCheckpoint, TransferRecovery } from "./transfer-recovery.js";
import { shownError, type QueueEntry, type QueuedTransferRequest, type TransferRequestQueue } from "./transfer-request-queue.js";
import { TransferRollbackService } from "./transfer-rollback.js";
import { TransferValidationService, type ValidationOutcome } from "./transfer-validation.js";

export { JobObservationStopped } from "./transfer-job-monitor.js";

type TransferPreflightContext = {
	exportId: string;
	exportData: StoredExport;
	transferId: string;
	sourceExportId: string;
	targetInstanceId: number;
	innerData: Record<string, unknown>;
	lineage: string;
	lineageGeneration: number;
};

export class TransferOrchestrator {
	private plugin: IControllerPlugin;
	private messages: typeof import("../../messages.js");
	private settlingTransfers = new Map<string, Promise<void>>();
	private startingTransfers = new Map<string, { targetInstanceId: number; result: Promise<TransferStartResult> }>();
	readonly requestQueue: TransferRequestQueue;
	private readonly admission: TransferAdmission;
	private recoveryRunning = false;
	private readonly recovery: TransferRecovery;
	private readonly monitor: TransferJobMonitor;
	private readonly rollback: TransferRollbackService;
	private readonly validation: TransferValidationService;
	private interruptedSources = new Set<string>();
	private stopped = false;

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
		this.admission = new TransferAdmission(plugin, operation => this.updateTransfer(operation),
			entry => this.runQueuedRequest(entry), entry => this.recovery.restoreAdmission(entry));
		this.requestQueue = this.admission.requestQueue;
		this.monitor = new TransferJobMonitor(plugin, messages, {
			isStopped: () => this.stopped,
			updateTransfer: transfer => this.updateTransfer(transfer),
			pruneOldTransfers: () => this.pruneOldTransfers(),
			observeJobs: () => this.observeJobs(),
			recoverExportArtifact: (transfer, epoch) => this.recoverExportArtifact(transfer, epoch),
			hasInterruptedSource: transferId => this.interruptedSources.has(transferId),
			reconcileInterruptedSource: transfer => this.reconcileInterruptedSource(transfer),
			handleTransferValidation: event => this.handleTransferValidation(event),
		});
		this.rollback = new TransferRollbackService(plugin, messages, this.requestQueue, {
			isStopped: () => this.stopped,
			isStarting: transferId => this.startingTransfers.has(transferId),
			updateTransfer: transfer => this.updateTransfer(transfer),
			pruneOldTransfers: () => this.pruneOldTransfers(),
			clearInterruptedSource: transferId => { this.interruptedSources.delete(transferId); },
			markPendingRollback: (transferId, details) => this.markPendingRollback(transferId, details),
			sendUnlockRequest: (sourceInstanceId, platformIndex, forceName, platformName, sourceJobId) =>
				this.sendUnlockRequest(sourceInstanceId, platformIndex, forceName, platformName, sourceJobId),
			tryUnlockSource: (transferId, transfer) => this.tryUnlockSource(transferId, transfer),
		});
		this.validation = new TransferValidationService(plugin, messages, {
			updateTransfer: transfer => this.updateTransfer(transfer),
			pruneOldTransfers: () => this.pruneOldTransfers(),
			markPendingRollback: (transferId, details) => this.markPendingRollback(transferId, details),
			tryUnlockSource: (transferId, transfer) => this.tryUnlockSource(transferId, transfer),
			broadcastTransferAbort: (transfer, reason) => this.broadcastTransferAbort(transfer, reason),
			handleValidationSuccess: (transferId, transfer) => this.handleValidationSuccess(transferId, transfer),
			handleValidationFailure: (transferId, transfer, validation) => this.handleValidationFailure(transferId, transfer, validation),
		});
		this.recovery = new TransferRecovery(plugin, this.requestQueue, operation => {
			if (operation.operationType === "export") this.monitor.restoredExports.add(operation.transferId);
			if (operation.operationType === "transfer" && operation.status === "preparing") {
				this.interruptedSources.add(operation.transferId);
			}
		});
	}

	get logger() { return this.plugin.logger; }
	get txLogger() { return this.plugin.txLogger; }
	get subscriptions() { return this.plugin.subscriptions; }
	get observer() { return this.monitor.observer; }
	get observationDue() { return this.monitor.observationDue; }
	get rollbackRetries() { return this.rollback.rollbackRetries; }

	observeUnconfirmedExport(operation: ActiveTransfer, reason: string) {
		return this.monitor.observeUnconfirmedExport(operation, reason);
	}

	restoreImportObservations() {
		this.recovery.restoreDetails();
	}

	completeStoredExport(operation: ActiveTransfer, stored: StoredExport, recovered = false): Promise<void> {
		return this.monitor.completeStoredExport(operation, stored, recovered);
	}

	private recoverExportArtifact(transfer: ActiveTransfer, epoch: string) {
		return this.monitor.recoverExportArtifact(transfer, epoch);
	}

	waitForStoredExport(exportId: string) {
		return this.monitor.waitForStoredExport(exportId);
	}

	broadcastTransferAbort(transfer: ActiveTransfer, reason: string) {
		return this.rollback.broadcastTransferAbort(transfer, reason);
	}

	updateTransfer(transfer: ActiveTransfer) {
		this.subscriptions.emitTransferUpdate(transfer);
		this.subscriptions.queueTreeBroadcast(transfer.forceName || "player");
	}

	tryUnlockSource(transferId: string, transfer: ActiveTransfer) {
		return this.rollback.tryUnlockSource(transferId, transfer);
	}

	getValidationTimeoutMs(): number {
		return this.monitor.getValidationTimeoutMs();
	}

	scheduleValidationTimeout(transferId: string) {
		this.monitor.scheduleValidationTimeout(transferId);
	}

	observeJobs(): Promise<void> {
		return this.monitor.observeJobs();
	}

	closeUnknownUpload(operationId: string): Promise<SimpleResponse> {
		return this.monitor.closeUnknownUpload(operationId);
	}

	handleValidationSuccess(transferId: string, transfer: ActiveTransfer): Promise<ValidationOutcome> {
		return this.validation.handleValidationSuccess(transferId, transfer);
	}

	handleValidationFailure(transferId: string, transfer: ActiveTransfer, validation: ValidationResult | undefined) {
		return this.validation.handleValidationFailure(transferId, transfer, validation);
	}

	private sendUnlockRequest(sourceInstanceId: number, platformIndex: number, forceName: string, platformName?: string, sourceJobId?: string): Promise<string | null> {
		return this.rollback.sendUnlockRequest(sourceInstanceId, platformIndex, forceName, platformName, sourceJobId);
	}

	async recoverPendingTransfers() {
		void this.monitor.observeInBackground();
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
					let outcome: ValidationOutcome;
					if (effectiveRollback) {
						if (!intent.rollbackPending) {
							await this.markPendingRollback(intent.transferId);
						}
						outcome = await this.rollback.recoverRollback(intent, current);
					} else {
						outcome = await this.handleValidationSuccess(intent.transferId, current);
						if (!outcome.sourceResolved && outcome.destinationHoldMissing && current.awaitingLateVerdict
							&& !this.startingTransfers.has(intent.transferId)) {
							outcome = await this.rollback.reconcileAbsentDestination(intent, current);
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

	async transferPlatform(exportId: string, targetInstanceId: number, exportMetrics: Record<string, unknown> | null = null, transferStartedAt: number | null = null, targetPlanet: string | null = null): Promise<TransferStartResult> {
		// Automatic gateway requests reach this path without browser queue admission.
		// An unreadable journal cannot prove that an earlier delivery never happened.
		if (this.requestQueue.admissionError) {
			return { success: false, safeToUnlockSource: false, error: `${this.requestQueue.admissionError} `
				+ "A platform that is already locked for this transfer stays locked: only the file shows whether it has left." };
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
		const preflight = await this.preflightTransferStart(exportId, targetInstanceId);
		if (!preflight.ok) return preflight.result;
		const initialized = await this.initializeTransferRecord(preflight, exportMetrics, transferStartedAt);
		if (!initialized.ok) return initialized.result;
		return this.dispatchTransferImport(preflight, initialized.transfer, targetPlanet);
	}

	private async preflightTransferStart(
		exportId: string,
		targetInstanceId: number,
	): Promise<{ ok: false; result: TransferStartResult } | ({ ok: true } & TransferPreflightContext)> {
		const exportData = this.plugin.platformStorage.get(exportId);
		if (!exportData) {
			return { ok: false, result: { success: false, error: unreadableFile(this.plugin, "exports") ?? `Export not found: ${exportId}`, safeToUnlockSource: true } };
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
					return { ok: false, result: { success: false, safeToUnlockSource: false,
						error: `Transfer ${transferId} is already active for destination ${existingTransfer.targetInstanceId}` } };
				}
				return { ok: false, result: { success: true, transferId, message: `Transfer already active: ${transferId}` } };
			}
		}
		if (existingTransfer || this.requestQueue.handoffs.has(transferId) || this.plugin.pendingTransfers?.has(transferId)
			|| this.plugin.auditIndex?.has(transferId)
			|| this.plugin.persistedTransactionLogs?.some(log => log.transferId === transferId)) {
			return { ok: false, result: { success: false, safeToUnlockSource: false,
				error: `Export ${transferId} already belongs to a handoff. Create a NEW export, or use Restore from snapshot for deliberate recovery.` } };
		}
		// The readable queue journal showed above that this export was never handed to a destination, so its source may be released.
		const unreadable = this.admission.unreadableFileRefusal();
		if (unreadable) return { ok: false, result: { success: false, safeToUnlockSource: true, error: `${unreadable} The source platform is unchanged.` } };
		if ([exportData.instanceId, targetInstanceId].some(id => this.plugin.recoveryReservations?.has(id))) {
			return { ok: false, result: { success: false, error: "Instance is reconciling its loaded save; retry after recovery completes",
				safeToUnlockSource: !this.plugin.recoveryReservations?.has(exportData.instanceId) } };
		}
		const admittedRequestId = timingContext.getStore()?.jobId;
		const admitted = (admittedRequestId !== undefined && this.requestQueue.entries.has(admittedRequestId))
			|| [...this.requestQueue.entries.values()].some(entry => entry.operation.sourceInstanceId === exportData.instanceId
				&& entry.operation.sourceExportId === sourceExportId);
		const clusterPaused = admitted ? null : this.plugin.clusterPauseRefusal?.([exportData.instanceId, targetInstanceId]);
		if (clusterPaused) return { ok: false, result: { success: false, safeToUnlockSource: true, error: `${clusterPaused} The source platform is unchanged.` } };
		const unlinked = this.admission.linkRefusal(exportData.instanceId, targetInstanceId);
		if (unlinked) return { ok: false, result: { success: false, safeToUnlockSource: true, error: `${unlinked} The source platform is unchanged.` } };
		if (!this.plugin.isInstanceOnline(targetInstanceId)) {
			const name = this.plugin.platformTree.resolveInstanceName(targetInstanceId);
			return { ok: false, result: { success: false, safeToUnlockSource: true, error:
				`Destination instance ${name ? `"${name}" ` : ""}(${targetInstanceId}) is offline — `
				+ "transfer refused before starting. The source platform is unchanged; retry when the "
				+ "destination is running." } };
		}
		for (const [instanceId, role] of [[exportData.instanceId, "source"], [targetInstanceId, "destination"]] as const) {
			const refusal = await this.plugin.autoPauseRefusal(instanceId, role);
			if (refusal) return { ok: false, result: { success: false, safeToUnlockSource: true, error: `${refusal} The source platform is unchanged.` } };
		}
		const innerData = exportData.exportData;
		if (!isLineage(innerData?.lineage) || !isGeneration(innerData?.generation)) {
			return { ok: false, result: { success: false, safeToUnlockSource: true,
				error: "This export has no platform lineage and cannot be transferred. Create a new export; download is unaffected." } };
		}
		if (innerData.purpose === "resolution") {
			return { ok: false, result: { success: false, safeToUnlockSource: false,
				error: "This export is a resolution snapshot and cannot be transferred. Download it or restore it deliberately instead." } };
		}
		const lineage = innerData.lineage;
		const lineageGeneration = innerData.generation;
		const presence = (await this.plugin.lineagePresence(new Map([[targetInstanceId, new Set([lineage])]])))
			.get(`${targetInstanceId}\u0000${lineage}`);
		if (presence?.state !== "absent") {
			return { ok: false, result: { success: false, safeToUnlockSource: true, error: presence?.state === "present"
				? "The destination already has a copy of this platform, possibly quarantined; resolve the quarantined copy first. The source platform is unchanged."
				: `The destination could not confirm it has no copy of this platform (${presence?.state === "unknown" ? presence.reason : "no answer"}). The source platform is unchanged.` } };
		}
		const innerPlatform = innerData.platform as { force?: string } | undefined;
		const original = await this.rollback.querySourceLockState({ sourceInstanceId: exportData.instanceId, platformIndex: Number(exportData.platformIndex),
			platformName: exportData.platformName, forceName: String(innerData.force_name || innerPlatform?.force || "player") }, sourceExportId);
		if (original.state !== "pre_commit") {
			this.logger.warn(`Export ${transferId} was not sent; its original is ${original.state}${original.error ? `: ${original.error}` : ""}`);
			return { ok: false, result: { success: false, safeToUnlockSource: !["committed", "source_gone_matching_transfer"].includes(original.state),
				error: original.state === "unknown/offline"
					? "The server of the original ship could not be asked whether the ship is still locked for this transfer. Nothing was sent. Make sure that the server runs, then try again."
					: "The original ship is not locked for this export, so the stored copy could be a second ship or an old state of it. Nothing was sent. "
						+ "Start a normal transfer from the dashboard, the Gateway window or with clusterioctl surface-export start-transfer." } };
		}
		return { ok: true, exportId, exportData, transferId, sourceExportId, targetInstanceId, innerData, lineage, lineageGeneration };
	}

	private async initializeTransferRecord(
		preflight: TransferPreflightContext,
		exportMetrics: Record<string, unknown> | null,
		transferStartedAt: number | null,
	): Promise<{ ok: false; result: TransferStartResult } | { ok: true; transfer: ActiveTransfer }> {
		const { exportId, exportData, transferId, sourceExportId, targetInstanceId, innerData, lineage, lineageGeneration } = preflight;
		timingContext.enterWith(this.txLogger.beginObservation(transferId));
		const { payloadMetrics, itemCounts, fluidCounts } = timedSync("Payload preparation", () => buildPayloadMetrics(innerData));
		const platformInfo = (innerData?.platform && typeof innerData.platform === "object"
			? innerData.platform
			: {}) as { force?: string };
		const mergedExportMetrics = mergeExportMetrics(exportData.exportMetrics, exportMetrics);

		const topLevelIndex = exportData.platformIndex;
		const sourcePlatformIndex = Number.isInteger(topLevelIndex) ? (topLevelIndex as number) : null;
		if (sourcePlatformIndex === null || sourcePlatformIndex < 1) {
			return { ok: false, result: { success: false, safeToUnlockSource: true, error: `Transfer aborted: source platform index unavailable (top-level=${String(topLevelIndex)})` } };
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
		operation.lineage = lineage;
		operation.lineageGeneration = lineageGeneration;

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
			return { ok: false, result: { success: false, safeToUnlockSource: true, error: "Failed to initialize transfer state" } };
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
		return { ok: true, transfer };
	}

	private async dispatchTransferImport(
		preflight: TransferPreflightContext,
		transfer: ActiveTransfer,
		targetPlanet: string | null,
	): Promise<TransferStartResult> {
		const { exportId, exportData, transferId, targetInstanceId, innerData } = preflight;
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
				return { success: false, safeToUnlockSource: false, error: this.requestQueue.admissionError };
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
		if (pending) { await pending; return { success: false, error }; }
		const work = Promise.resolve().then(() => this.handleImportFailureMeasured(transferId, error, transmissionMs));
		this.settlingTransfers.set(transferId, work);
		try { await work; } finally { this.settlingTransfers.delete(transferId); }
		return { success: false, error };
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
		await this.rollback.reconcileInterruptedSourceMeasured(transfer);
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

	private async reconcileInterruptedSource(transfer: ActiveTransfer): Promise<void> {
		const pending = this.settlingTransfers.get(transfer.transferId);
		if (pending) return pending;
		const work = this.rollback.reconcileInterruptedSourceMeasured(transfer);
		this.settlingTransfers.set(transfer.transferId, work);
		try { await work; } finally { this.settlingTransfers.delete(transfer.transferId); }
	}

	async handleTransferValidation(event: TransferValidationEvent): Promise<void> {
		const inFlight = this.settlingTransfers.get(event.transferId);
		if (inFlight) {
			await inFlight;
			if (this.plugin.activeTransfers.get(event.transferId)?.awaitingLateVerdict) return this.handleTransferValidation(event);
			return;
		}
		const settling = timingContext.run(this.txLogger.clock(event.transferId), () =>
			timed("Destination verdict handling", "inclusive", () => this.validation.handleTransferValidationMeasured(event)));
		this.settlingTransfers.set(event.transferId, settling);
		try { await settling; }
		finally { this.settlingTransfers.delete(event.transferId); }
	}

	pruneOldTransfers() {
		if (this.plugin.activeTransfers.size <= 100) return;
		const sorted = [...this.plugin.activeTransfers.entries()].filter(([id, transfer]) =>
			hasRecordedOutcome(transfer.status) && transfer.status !== "cleanup_failed" && !transfer.timingPendingRecovery
			&& !transfer.awaitingLateVerdict && !this.plugin.pendingTransfers?.has(id)
			&& !transfer.validationResult?.cleanup_failed);
		sorted.sort((a, b) => (b[1].startedAt || 0) - (a[1].startedAt || 0));
		for (let i = 100; i < sorted.length; i++) {
			this.plugin.activeTransfers.delete(sorted[i][0]);
			this.monitor.forget(sorted[i][0]);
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
					operation.jobObservation = { state: "unavailable", message: "Status unavailable", reason: exportResponse?.error };
					await this.txLogger.persistTransactionLog(observationId);
				}
				return { success: true, message: "Source admission is unconfirmed; awaiting job status" };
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
					operation.jobObservation = { state: "unavailable", message: "Status unavailable", reason: shownError(err) };
					operation.timingPendingRecovery = true;
					this.updateTransfer(operation);
					await this.txLogger.persistTransactionLog(operation.transferId);
				}
				return { success: true, message: "Source status unavailable; protections retained" };
			}
			return { success: false, error: errMsg };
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
