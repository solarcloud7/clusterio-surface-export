import fs from "fs/promises";
import { snapshotAvailability } from "../../shared/snapshot.js";
import { enqueueWrite, writeOutputFile } from "../storage/persist-queue.js";
import { reportSave, unreadableFile } from "../storage/controller-files.js";
import { FailureLog, stackOf } from "../common/failure-log.js";
import { buildAuditRow, type AuditRow } from "./audit-ledger.js";
import { selectRetainedDetail, MIN_DETAIL_ENTRIES, MAX_DETAIL_ENTRIES } from "./detail-retention.js";
import type { IControllerPlugin, ActiveTransfer, StoredExport, PersistedTransactionLog } from "../common/controller-types.js";
import { TimingTracker } from "./timing-tracker.js";
import { MAX_ARRIVAL_WARNINGS, newArrivalWarnings } from "./arrival-warnings.js";
import { restoreIssue, type ArrivalWarning } from "../../shared/dto.js";
import type { TimingRecord } from "../../shared/timing.js";
import { getErrorMessage, PLUGIN_NAME } from "../../helpers.js";
import { lateDestinationCleanupFromEvents, sourceRollbackFromEvents, type SourceRollback } from "../../shared/recovery.js";
import { hasFailed, hasRecordedOutcome } from "../../shared/operation-lifecycle.js";
import { formatMs } from "../../shared/utils.js";

export class TransactionLogger {
	private recoveryHydrated = new WeakSet<object>();
	private plugin: IControllerPlugin;
	private timing: TimingTracker;
	private failures = new FailureLog();

	get clocks() {
		return this.timing.clocks;
	}

	get spans() {
		return this.timing.spans;
	}

	get pendingTiming() {
		return this.timing.pendingTiming;
	}

	get timingWrites() {
		return this.timing.timingWrites;
	}

	clock(id: string) {
		return this.timing.clock(id);
	}

	beginObservation(id: string) {
		return this.timing.beginObservation(id);
	}

	bindObservation(from: string, to: string) {
		this.timing.bindObservation(from, to);
	}

	rejectObservation(id: string, request: Record<string, unknown>, error: string) {
		return this.timing.rejectObservation(id, request, error);
	}

	getObservedDuration(transfer: ActiveTransfer): number | null {
		return this.timing.getObservedDuration(transfer);
	}

	finishObservation(transfer: ActiveTransfer) {
		this.timing.finishObservation(transfer);
	}

	collectTiming(transfer: ActiveTransfer): boolean {
		return this.timing.collectTiming(transfer);
	}

	acceptTiming(record: TimingRecord) {
		this.timing.acceptTiming(record);
	}

	captureStoredTiming(stored: StoredExport) {
		this.timing.captureStoredTiming(stored);
	}

	private async writeDetails() {
		await reportSave(this.plugin, "transferDetails", () => enqueueWrite(this.plugin.transactionLogPath,
			() => writeOutputFile(this.plugin.transactionLogPath, JSON.stringify(this.plugin.persistedTransactionLogs, null, 2))));
		this.failures.worked("details");
	}

	scheduleTimingWrite(id: string) {
		this.timing.scheduleTimingWrite(id);
	}

	constructor(plugin: IControllerPlugin) {
		this.plugin = plugin;
		this.timing = new TimingTracker(plugin, {
			onAcceptTiming: record => this.acceptTiming(record),
			onScheduleTimingWrite: id => this.scheduleTimingWrite(id),
			applyDetailRetention: entries => this.applyDetailRetention(entries),
			writeDetails: () => this.writeDetails(),
			persistTransactionLog: (id, profile) => this.persistTransactionLog(id, profile),
			buildDetailedTransferSummary: (id, transfer) => this.buildDetailedTransferSummary(id, transfer),
			reportDetailsFailure: error => {
				if (this.failures.isNew("details", error)) this.plugin.logger.error(`Failed to persist transaction log: ${stackOf(error)}`);
			},
		});
	}

	private hydrateRecovery(
		transfer: { sourceRollback?: SourceRollback | null; lateDestinationCleanup?: boolean | null },
		events: { eventType?: unknown; settledStatus?: unknown; newStatus?: unknown }[],
	) {
		if (!this.recoveryHydrated.has(transfer)) {
			transfer.sourceRollback ??= sourceRollbackFromEvents(events);
			transfer.lateDestinationCleanup ??= lateDestinationCleanupFromEvents(events);
			this.recoveryHydrated.add(transfer);
		}
	}

	buildTransferInfo(transfer: ActiveTransfer) {
		this.hydrateRecovery(transfer, this.plugin.transactionLogs.get(transfer.transferId) || []);
		return {
			lateDestinationCleanup: transfer.lateDestinationCleanup,
			sourceRollback: transfer.sourceRollback,
			timingPendingRecovery: transfer.timingPendingRecovery,
			sourceRestored: !transfer.timingPendingRecovery && hasFailed(transfer.status) && transfer.status !== "cleanup_failed"
				&& transfer.sourceRollback === "succeeded",
			queuedRequestId: transfer.queuedRequestId,
			transferId: transfer.transferId,
			operationType: transfer.operationType || "transfer",
			exportId: transfer.exportId,
			sourceExportId: transfer.sourceExportId,
			artifactSizeBytes: transfer.artifactSizeBytes ?? null,
			platformName: transfer.platformName,
			platformIndex: transfer.platformIndex,
			platformUid: transfer.platformUid,
			lineage: transfer.lineage ?? null,
			lineageGeneration: transfer.lineageGeneration ?? null,
			forceName: transfer.forceName,
			sourceInstanceId: transfer.sourceInstanceId,
			sourceInstanceName: transfer.sourceInstanceName || this.plugin.platformTree.resolveInstanceName(transfer.sourceInstanceId),
			targetInstanceId: transfer.targetInstanceId,
			targetInstanceName: transfer.targetInstanceName || this.plugin.platformTree.resolveInstanceName(transfer.targetInstanceId),
			status: transfer.status,
			jobObservation: transfer.jobObservation,
			destinationJobId: transfer.destinationJobId,
			jobEpoch: transfer.jobEpoch,
			startedAt: transfer.startedAt || null,
			observedDurationMs: transfer.observedDurationMs ?? null,
			completedAt: transfer.completedAt || null,
			failedAt: transfer.failedAt || null,
			error: transfer.error || null,
			arrivalWarnings: transfer.arrivalWarnings,
			restoreIssue: restoreIssue(transfer.validationResult?.restoreReport),
		};
	}

	getLastEventTimestamp(transferId: string) {
		const events = this.plugin.transactionLogs.get(transferId);
		if (!events || !events.length) {
			return null;
		}
		return events[events.length - 1].timestampMs || null;
	}

	buildTransferSummary(transferId: string, transfer: ActiveTransfer, lastEventAt: number | null = null) {
		this.timing.finishObservation(transfer);
		const info = this.buildTransferInfo(transfer);
		const storedExport = info.exportId ? this.plugin.platformStorage.get(info.exportId) : null;
		const artifactSizeBytes = info.artifactSizeBytes
			?? storedExport?.size
			?? (typeof transfer?.payloadMetrics?.payloadSizeKB === "number"
				? Math.round(transfer.payloadMetrics.payloadSizeKB * 1024)
				: null);
		const downloadable = Boolean(storedExport?.exportData);
		return {
			queuedRequestId: info.queuedRequestId,
			// The page keeps a field that an update leaves out, so null takes an old reason back.
			queueReason: info.status === "queued" ? transfer.queueReason ?? null : undefined,
			timingPendingRecovery: info.timingPendingRecovery,
			sourceRestored: info.sourceRestored,
			sourceRollback: info.sourceRollback,
			lateDestinationCleanup: info.lateDestinationCleanup,
			jobObservation: transfer.jobObservation,
			arrivalWarnings: info.arrivalWarnings,
			restoreIssue: info.restoreIssue,
			transferId,
			operationType: info.operationType,
			exportId: info.exportId || null,
			artifactSizeBytes,
			downloadable,
			...snapshotAvailability(storedExport?.exportData, unreadableFile(this.plugin, "exports")),
			snapshotTimestamp: storedExport?.timestamp ?? null,
			platformName: info.platformName,
			sourceInstanceId: info.sourceInstanceId,
			sourceInstanceName: info.sourceInstanceName,
			targetInstanceId: info.targetInstanceId,
			targetInstanceName: info.targetInstanceName,
			status: info.status,
			observedDurationMs: info.observedDurationMs,
			startedAt: info.startedAt,
			completedAt: info.completedAt,
			failedAt: info.failedAt,
			error: info.error,
			lastEventAt,
		};
	}

	resolveTransferResult(status: string) {
		if (status === "completed") {
			return "SUCCESS";
		}
		if (hasFailed(status)) {
			return "FAILED";
		}
		if (status === "unknown") return "UNKNOWN";
		return "IN_PROGRESS";
	}

	buildPhaseSummary(transfer: ActiveTransfer) {
		const phaseSummary: Record<string, number> = {};
		if (!transfer?.phases) {
			return phaseSummary;
		}
		for (const [name, phase] of Object.entries(transfer.phases)) {
			if ((phase as { durationMs?: number })?.durationMs !== undefined) {
				phaseSummary[`${name}Ms`] = (phase as { durationMs: number }).durationMs;
			}
		}
		return phaseSummary;
	}

	buildDetailedTransferSummary(transferId: string, transfer: ActiveTransfer, lastEventAt: number | null = null) {
		this.timing.collectTiming(transfer);
		const info = this.buildTransferInfo(transfer);
		const endAt = info.completedAt || info.failedAt || lastEventAt || Date.now();
		const durationMs = transfer.observedDurationMs ?? (transfer.timing?.v === 1 ? null : info.startedAt ? Math.max(0, endAt - info.startedAt) : null);
		const validation = transfer.validationResult || null;
		const sourceVerification = transfer.sourceVerification
			|| (validation && { itemCounts: validation.expectedItemCounts, fluidCounts: validation.expectedFluidCounts });

		return {
			transferId,
			timing: transfer.timing ?? null,
			timingBoundary: transfer.operationType === "transfer" && transfer.exportMetrics?.requestExportAndLockMs == null
				? "Controller observation begins after the source export was stored. Earlier source Lua work is measured separately."
				: "Observed request through terminal result and required cleanup acknowledgement. Audit persistence is shown separately.",
			operationType: info.operationType,
			result: this.resolveTransferResult(info.status),
			status: info.status,
			totalDurationMs: durationMs,
			totalDurationStr: formatMs(durationMs) || null,
			phases: this.buildPhaseSummary(transfer),
			platform: {
				name: info.platformName,
				index: info.platformIndex ?? null,
				source: {
					instanceId: info.sourceInstanceId,
					instanceName: info.sourceInstanceName,
				},
				destination: {
					instanceId: info.targetInstanceId,
					instanceName: info.targetInstanceName,
				},
			},
			export: transfer.exportMetrics || null,
			payload: transfer.payloadMetrics || null,
			import: transfer.importMetrics || null,
			validation,
			sourceVerification,
			startedAt: info.startedAt,
			completedAt: info.completedAt,
			failedAt: info.failedAt,
			lastEventAt,
			error: info.error || null,
			arrivalWarnings: info.arrivalWarnings,
		};
	}

	private storedSummary(transferId: string, info: AuditRow | PersistedTransactionLog["transferInfo"], lastEventAt: number | null) {
		return {
			transferId,
			operationType: info.operationType ?? "transfer",
			exportId: info.exportId || null,
			artifactSizeBytes: info.artifactSizeBytes ?? null,
			downloadable: false,
			platformName: info.platformName || "Unknown",
			sourceInstanceId: info.sourceInstanceId ?? -1,
			sourceInstanceName: info.sourceInstanceName ?? null,
			targetInstanceId: info.targetInstanceId ?? -1,
			targetInstanceName: info.targetInstanceName ?? null,
			status: info.status || "unknown",
			timingPendingRecovery: info.timingPendingRecovery,
			sourceRestored: info.sourceRestored,
			sourceRollback: info.sourceRollback,
			lateDestinationCleanup: info.lateDestinationCleanup,
			arrivalWarnings: info.arrivalWarnings ?? undefined,
			restoreIssue: info.restoreIssue,
			...(info.observedDurationMs !== undefined ? { observedDurationMs: info.observedDurationMs } : {}),
			startedAt: info.startedAt || null,
			completedAt: info.completedAt || null,
			failedAt: info.failedAt || null,
			error: info.error || null,
			lastEventAt,
			registrySource: "persisted" as const,
			revisions: this.plugin.auditRevisions.get(transferId) ?? 0,
		};
	}

	getTransferSummaries(limit = 50) {
		const byId = new Map();

		for (const [transferId, transfer] of this.plugin.activeTransfers) {
			byId.set(transferId, {
				...this.buildTransferSummary(
					transferId,
					transfer,
					this.getLastEventTimestamp(transferId),
				),
				registrySource: "active" as const,
			});
		}

		for (const row of this.plugin.auditIndex.values()) {
			if (!byId.has(row.transferId)) byId.set(row.transferId, this.storedSummary(row.transferId, row, row.lastEventAt ?? null));
		}

		for (const persistedLog of this.plugin.persistedTransactionLogs) {
			const transferInfo = persistedLog.transferInfo || {};
			this.hydrateRecovery(transferInfo, persistedLog.events || []);
			const existing = byId.get(persistedLog.transferId);
			const ledgerRow = this.plugin.auditIndex.get(persistedLog.transferId);
			const sameAttempt = transferInfo.startedAt != null && transferInfo.startedAt === ledgerRow?.startedAt;
			// A start row is not a verdict. Retained terminal detail can survive a
			// missing terminal append; do not resurrect that attempt as in transit.
			const retainedVerdict = existing?.registrySource === "persisted"
				&& ledgerRow?.rowKind === "start"
				&& sameAttempt
				&& hasRecordedOutcome(transferInfo.status);
			if (existing && !retainedVerdict) {
				if (existing.registrySource === "persisted" && ledgerRow
					&& sameAttempt && existing.status === transferInfo.status
					&& persistedLog.savedAt >= ledgerRow.savedAt) {
					if (existing.timingPendingRecovery === undefined) {
						existing.timingPendingRecovery = transferInfo.timingPendingRecovery;
					}
					if (existing.sourceRestored === undefined) existing.sourceRestored = transferInfo.sourceRestored;
					if (existing.sourceRollback === undefined) existing.sourceRollback = transferInfo.sourceRollback;
					existing.arrivalWarnings ??= transferInfo.arrivalWarnings ?? undefined;
					existing.restoreIssue ??= transferInfo.restoreIssue;
					if (existing.lateDestinationCleanup === undefined) {
						existing.lateDestinationCleanup = transferInfo.lateDestinationCleanup;
					}
				}
				continue;
			}
			const events = Array.isArray(persistedLog.events) ? persistedLog.events : [];
			const lastEvent = events.length ? events[events.length - 1] : null;
			byId.set(persistedLog.transferId, this.storedSummary(persistedLog.transferId, transferInfo, lastEvent?.timestampMs || null));
		}

		return Array.from(byId.values())
			.map(summary => {
				const storedExport = summary.exportId ? this.plugin.platformStorage.get(summary.exportId) : null;
				return {
					...summary,
					queuedRequestId: summary.queuedRequestId ?? this.plugin.persistedTransactionLogs.find(log => log.transferId === summary.transferId)?.transferInfo.queuedRequestId,
					artifactSizeBytes: summary.artifactSizeBytes ?? storedExport?.size ?? null,
					downloadable: Boolean(storedExport?.exportData),
					...snapshotAvailability(storedExport?.exportData, unreadableFile(this.plugin, "exports")),
					snapshotTimestamp: storedExport?.timestamp ?? null,
				};
			})
			.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
			.slice(0, limit);
	}

	logTransactionEvent(transferId: string, eventType: string, message: string, data: Record<string, unknown> = {}, atMs: number | null = null) {
		const observed = this.plugin.activeTransfers.get(transferId);
		const rollback = sourceRollbackFromEvents([{ eventType }]);
		if (observed && rollback) observed.sourceRollback = rollback;
		if (observed && lateDestinationCleanupFromEvents([{ eventType, ...data }])) observed.lateDestinationCleanup = true;
		if (observed) this.timing.finishObservation(observed);

		const now = atMs ?? Date.now();
		const events = this.plugin.transactionLogs.get(transferId) ?? [];
		this.plugin.transactionLogs.set(transferId, events);

		const elapsedMs = atMs === null && this.timing.hasClock(transferId) ? this.clock(transferId).offset() : observed?.startedAt ? now - observed.startedAt : 0;
		const lastEvent = events.length > 0 ? events[events.length - 1] : null;
		const deltaMs = lastEvent?.timestampMs ? now - lastEvent.timestampMs : 0;

		const event = {
			timestamp: new Date(now).toISOString(),
			timestampMs: now,
			elapsedMs,
			deltaMs,
			eventType,
			message,
			...data,
		};

		events.push(event);
		this.plugin.logger.info(`[Transaction ${transferId}] +${elapsedMs}ms ${eventType}: ${message}`);
		this.plugin.subscriptions.emitLogUpdate(transferId, event);
	}

	/** Adds the warnings to the transfer and to its events. The same warning counts once. */
	addArrivalWarnings(transfer: ActiveTransfer, reported: ArrivalWarning[]): boolean {
		const known = transfer.arrivalWarnings ?? [];
		const added = this.acceptableWarnings(transfer.transferId, known, reported);
		if (!added.length) return false;
		transfer.arrivalWarnings = [...known, ...added];
		this.logArrivalWarnings(transfer.transferId, added);
		return true;
	}

	private acceptableWarnings(transferId: string, known: ArrivalWarning[], reported: ArrivalWarning[]) {
		const added = newArrivalWarnings(known, reported), room = MAX_ARRIVAL_WARNINGS - known.length;
		if (added.length > room && this.failures.isNew(`warnings of ${transferId}`, "full")) {
			this.plugin.logger.warn(`Transfer ${transferId} has more than ${MAX_ARRIVAL_WARNINGS} warnings. Its history keeps the first ${MAX_ARRIVAL_WARNINGS}, the log of its server names all.`);
		}
		return added.slice(0, Math.max(0, room));
	}

	private logArrivalWarnings(transferId: string, warnings: ArrivalWarning[]) {
		for (const { code, count, text } of warnings) this.logTransactionEvent(transferId, "arrival_warning", text, { code, count });
	}

	/**
	 * Some ticks after the release a server reports more that it could not put back. The transfer can still wait for the answer
	 * to its release, be finished, or have only its line in the list left. False when a history that cannot be read may hold it.
	 */
	async recordArrivalWarnings(transferId: string, instanceId: number, reported: ArrivalWarning[]): Promise<boolean> {
		const { activeTransfers, persistedTransactionLogs, auditIndex, transactionLogs } = this.plugin;
		const active = activeTransfers.get(transferId);
		const detail = persistedTransactionLogs.find(log => log.transferId === transferId), row = auditIndex.get(transferId);
		const known = active ?? detail?.transferInfo ?? row;
		if (!known) return !unreadableFile(this.plugin, "transferDetails") && !unreadableFile(this.plugin, "transferHistory");
		if (known.targetInstanceId !== instanceId) {
			this.plugin.logger.warn(`Ignoring warnings about transfer ${transferId} from another server (${instanceId})`);
			return true;
		}
		if (active) {
			if (!this.addArrivalWarnings(active, reported)) return true;
			await this.persistTransactionLog(transferId, hasRecordedOutcome(active.status));
			this.plugin.subscriptions.emitTransferUpdate(active);
			return true;
		}
		const previous = known.arrivalWarnings ?? row?.arrivalWarnings ?? [];
		const added = this.acceptableWarnings(transferId, previous, reported);
		if (!added.length) return true;
		const arrivalWarnings = [...previous, ...added], savedAt = Date.now();
		if (detail) {
			Object.assign(detail, { savedAt, transferInfo: { ...detail.transferInfo, arrivalWarnings }, summary: { ...detail.summary, arrivalWarnings } });
			if (!transactionLogs.has(transferId)) transactionLogs.set(transferId, [...detail.events ?? []]);
			this.logArrivalWarnings(transferId, added);
			detail.events = [...transactionLogs.get(transferId)!];
		}
		if (row) await this.plugin.recordAuditRow({ ...row, savedAt, arrivalWarnings });
		if (detail && !this.plugin.transactionLogLoadError) {
			await this.writeDetails().catch(error => {
				if (this.failures.isNew("details", error)) this.plugin.logger.error(`Failed to persist transaction log: ${stackOf(error)}`);
			});
		}
		return true;
	}

	startPhase(transferId: string, phaseName: string) {
		this.timing.startPhase(transferId, phaseName);
	}

	endPhase(transferId: string, phaseName: string) {
		return this.timing.endPhase(transferId, phaseName);
	}

	async archiveRecycledTransferId(transferId: string, startedAt: number | null | undefined) {
		const existing = this.plugin.persistedTransactionLogs.find(
			(log: PersistedTransactionLog) => log.transferId === transferId,
		);
		if (existing && (!startedAt
			|| (existing.transferInfo && existing.transferInfo.startedAt === startedAt))) {
			return;
		}
		if (existing) {
			const archivalId = `${transferId}@${existing.savedAt || Date.now()}`;
			existing.transferId = archivalId;
			if (existing.transferInfo) {
				existing.transferInfo.transferId = archivalId;
			}
			if (existing.summary) {
				existing.summary.transferId = archivalId;
			}
			await this.plugin.recordAuditRow(buildAuditRow({
				transferId: archivalId,
				rowKind: "terminal",
				savedAt: existing.savedAt || Date.now(),
				eventCount: (existing.events || []).length,
				lastEventAt: null,
				info: existing.transferInfo,
			}));
			this.plugin.logger.info(
				`[Transaction ${transferId}] id recycled by a new operation — prior record archived as ${archivalId}`,
			);
		}
		this.plugin.transactionLogs.delete(transferId);
	}

	async persistTransactionLog(transferId: string, profile = true) {
		let persistence: TimingRecord | undefined;
		let failed = false;
		try {
			const events = this.plugin.transactionLogs.get(transferId);
			const transfer = this.plugin.activeTransfers.get(transferId);

			if (!events || !transfer) return;

			this.timing.finishObservation(transfer);
			if (profile && this.timing.hasClock(transferId)) persistence = this.clock(transferId).start("Audit persistence", "inclusive");
			const transferInfo = this.buildTransferInfo(transfer);
			const summary = this.buildDetailedTransferSummary(transferId, transfer, this.getLastEventTimestamp(transferId));
			const entry = {
				transferId,
				transferInfo,
				summary,
				events: [...events],
				savedAt: Date.now(),
			};

			const allLogs = [...this.plugin.persistedTransactionLogs];
			const existingIndex = allLogs.findIndex((log: PersistedTransactionLog) => log.transferId === transferId);
			if (existingIndex !== -1) {
				allLogs.splice(existingIndex, 1, entry);
			} else {
				allLogs.push(entry);
			}
			const retained = this.applyDetailRetention(allLogs);
			this.plugin.persistedTransactionLogs = retained;
			this.pruneTransactionLogsMap(retained);

			if (profile) {
				await this.plugin.recordAuditRow(buildAuditRow({
					transferId,
					rowKind: "terminal",
					savedAt: entry.savedAt,
					eventCount: entry.events.length,
					lastEventAt: this.getLastEventTimestamp(transferId),
					info: transferInfo,
				}));
			}

			const { transactionLogLoadError } = this.plugin;
			if (transactionLogLoadError) {
				if (this.failures.isNew("details", transactionLogLoadError)) this.plugin.logger.error(
					`Refusing to write ${this.plugin.transactionLogPath}: the startup load failed `
					+ `(${transactionLogLoadError}) and the file is being preserved as-is. `
					+ "Transfers are still recorded in the audit ledger, so no transfer is being lost — "
					+ "only its detail. Repair or move the file aside and restart the controller.",
				);
				return;
			}

			// The audit append can yield to a newer checkpoint. Serialize the current
			// window when this write runs, so an older snapshot cannot undo it.
			await this.writeDetails();
		} catch (err: unknown) {
			failed = true;
			if (this.failures.isNew("details", err)) this.plugin.logger.error(`Failed to persist transaction log: ${stackOf(err)}`);
		} finally {
			if (persistence) this.clock(transferId).stop(persistence, failed ? "failed" : "completed");
		}
	}

	applyDetailRetention(entries: PersistedTransactionLog[]): PersistedTransactionLog[] {
		const raw = this.plugin.controller.config?.get(`${PLUGIN_NAME}.transaction_log_detail_entries`);
		const configured = Number(raw);
		if (raw === undefined || raw === null || !Number.isFinite(configured)) {
			return selectRetainedDetail(entries, { cap: 0, isPinned: () => false });
		}
		const cap = Math.min(MAX_DETAIL_ENTRIES, Math.max(MIN_DETAIL_ENTRIES, Math.floor(configured)));
		if (cap !== configured) {
			this.plugin.logger.warn(
				`${PLUGIN_NAME}.transaction_log_detail_entries is ${configured}; using ${cap} `
				+ `(allowed range ${MIN_DETAIL_ENTRIES}-${MAX_DETAIL_ENTRIES}).`,
			);
		}
		return selectRetainedDetail(entries, {
			cap,
			isPinned: entry => {
				if (!this.plugin.auditIndex.has(entry.transferId)) {
					return true;
				}
				return Boolean(
					entry.transferInfo?.exportId
					&& this.plugin.platformStorage.get(entry.transferInfo.exportId)?.exportData,
				);
			},
		});
	}

	pruneTransactionLogsMap(retained: PersistedTransactionLog[]) {
		const unresolved = [...this.plugin.auditIndex.values()]
			.filter(row => row.rowKind === "start")
			.map(row => row.transferId);
		const reachable = new Set<string>([
			...this.plugin.activeTransfers.keys(),
			...retained.map(entry => entry.transferId),
			...unresolved,
		]);
		for (const transferId of [...this.plugin.transactionLogs.keys()]) {
			if (!reachable.has(transferId)) {
				this.plugin.transactionLogs.delete(transferId);
			}
		}
	}

	async loadTransactionLogs() {
		try {
			const content = await fs.readFile(this.plugin.transactionLogPath, "utf8");
			const logs = JSON.parse(content);
			if (!Array.isArray(logs)) {
				this.plugin.persistedTransactionLogs = [];
				this.plugin.transactionLogLoadError = `expected a JSON array, found ${typeof logs}`;
				this.plugin.logger.error(
					`Transaction history at ${this.plugin.transactionLogPath} is valid JSON but is not an array `
					+ `(found ${typeof logs}). The file is being preserved as-is and detail writes are disabled `
					+ "for this session; transfers are still recorded in the audit ledger. Repair or move the "
					+ "file aside and restart the controller.",
				);
				return;
			}
			this.plugin.persistedTransactionLogs = logs;
			for (const entry of logs) {
				// Logs written before history carried the finding still have it in retained detail.
				if (entry.transferInfo && entry.summary?.validation?.restoreReport) {
					entry.transferInfo.restoreIssue ??= restoreIssue(entry.summary.validation.restoreReport);
				}
				if (entry.summary?.timing?.v !== 1) continue;
				entry.summary.timing.records = entry.summary.timing.records.map((record: TimingRecord) => record.status === "running"
					? { ...record, status: "interrupted", endMs: null, executionMs: null, error: "Controller restarted before a finish was recorded" }
					: record);
			}
			this.plugin.transactionLogLoadError = null;
			this.plugin.logger.info(`Loaded ${this.plugin.persistedTransactionLogs.length} transaction logs`);
		} catch (err: unknown) {
			if ((err as { code?: string }).code === "ENOENT") {
				this.plugin.persistedTransactionLogs = [];
				this.plugin.transactionLogLoadError = null;
				return;
			}
			this.plugin.transactionLogLoadError = getErrorMessage(err);
			this.plugin.logger.error(
				`Failed to load transaction history from ${this.plugin.transactionLogPath}: ${getErrorMessage(err)}. `
				+ "The file was left untouched; the Transaction Logs tab will appear empty this session. "
				+ "Restore from a backup, or repair or move the file aside, then restart the controller to recover the history.",
			);
		}
	}
}
