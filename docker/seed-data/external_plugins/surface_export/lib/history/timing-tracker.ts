import type { IControllerPlugin, ActiveTransfer, StoredExport, PersistedTransactionLog } from "../common/controller-types.js";
import { buildAuditRow } from "./audit-ledger.js";
import { TimingClock } from "./timing.js";
import { mergeTiming, type TimingRecord, type OperationTiming } from "../../shared/timing.js";
import { hasRecordedOutcome } from "../../shared/operation-lifecycle.js";

export interface TimingTrackerHooks {
	onAcceptTiming(record: TimingRecord): void;
	onScheduleTimingWrite(id: string): void;
	applyDetailRetention(entries: PersistedTransactionLog[]): PersistedTransactionLog[];
	writeDetails(): Promise<void>;
	persistTransactionLog(id: string, profile: boolean): Promise<void>;
	buildDetailedTransferSummary(id: string, transfer: ActiveTransfer): { timing: OperationTiming | null };
	reportDetailsFailure(error: unknown): void;
}

export class TimingTracker {
	private plugin: IControllerPlugin;
	private hooks: TimingTrackerHooks;
	readonly clocks = new Map<string, TimingClock>();
	readonly spans = new Map<string, TimingRecord>();
	readonly pendingTiming = new Map<string, { record: TimingRecord; received: number }>();
	readonly timingWrites = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(plugin: IControllerPlugin, hooks: TimingTrackerHooks) {
		this.plugin = plugin;
		this.hooks = hooks;
	}

	private isArtifactTiming(record: TimingRecord, stored: StoredExport): boolean {
		return (record.owner === "source-lua" && record.instanceId === stored.instanceId && record.exportId === stored.sourceExportId)
			|| (record.owner === "controller" && record.operationId === stored.exportId && record.stage.startsWith("Artifact "));
	}

	hasClock(id: string): boolean {
		return this.clocks.has(id);
	}

	clock(id: string): TimingClock {
		let clock = this.clocks.get(id);
		if (!clock) {
			if (this.clocks.size >= 1000) {
				for (const key of this.clocks.keys()) {
					const active = this.plugin.activeTransfers.get(key);
					if (active && !hasRecordedOutcome(active.status)) continue;
					this.clocks.delete(key);
					for (const spanKey of this.spans.keys()) if (spanKey.startsWith(`${key}:`)) this.spans.delete(spanKey);
					this.plugin.logger.warn(`Released retained timing clock ${key}; any later handler uses a new local clock`);
					break;
				}
			}
			clock = new TimingClock(id, "controller", record => this.hooks.onAcceptTiming(record));
			this.clocks.set(id, clock);
		}
		return clock;
	}

	beginObservation(id: string) {
		const previous = this.spans.get(`${id}:operation`);
		if (previous && previous.status !== "running") {
			this.clocks.delete(id);
			for (const key of this.spans.keys()) if (key.startsWith(`${id}:`)) this.spans.delete(key);
		}
		const clock = this.clock(id);
		if (!this.spans.has(`${id}:operation`)) this.spans.set(`${id}:operation`, clock.start("Observed operation", "inclusive"));
		return clock;
	}

	bindObservation(from: string, to: string) {
		const clock = this.clocks.get(from);
		if (!clock) return;
		this.clocks.delete(from);
		this.clocks.set(to, clock);
		const span = this.spans.get(`${from}:operation`);
		if (span) { this.spans.delete(`${from}:operation`); this.spans.set(`${to}:operation`, span); }
		clock.bind(to);
	}

	async rejectObservation(id: string, request: Record<string, unknown>, error: string) {
		const bound = [...this.clocks.values()].find(clock => clock.jobId === id);
		if (bound?.operationId && !this.clocks.has(id)) id = bound.operationId;
		if (this.plugin.activeTransfers.has(id)) return;
		const clock = this.clocks.get(id), root = this.spans.get(`${id}:operation`);
		if (!clock || !root) return;
		const kind = request.operationType === "import" || request.operationType === "export" ? request.operationType : "transfer";
		clock.stop(root, "failed");
		const timing: OperationTiming = { v: 1, records: [] };
		for (const [key, { record }] of this.pendingTiming) {
			if (record.operationId !== id && record.clockId !== clock.clockId) continue;
			timing.records.push(record); this.pendingTiming.delete(key);
		}
		// A rejected request may not identify any platform. It is evidence, never an executable transfer record.
		const info = {
			transferId: id, operationType: kind, platformName: `platform #${request.sourcePlatformIndex ?? "unknown"}`,
			sourceInstanceId: Number(request.sourceInstanceId) || -1,
			targetInstanceId: Number(request.targetInstanceId) || -1, status: "failed",
			error, startedAt: clock.startedAtUtc, failedAt: Date.now(),
			observedDurationMs: root.endMs! - root.startMs!,
		} satisfies PersistedTransactionLog["transferInfo"];
		const entry = { transferId: id, transferInfo: info,
			summary: { ...info, timing, totalDurationMs: info.observedDurationMs,
				timingBoundary: "Controller observation of a rejected request; no active operation record was created." },
			events: [], savedAt: Date.now() };
		this.plugin.persistedTransactionLogs = this.hooks.applyDetailRetention([...this.plugin.persistedTransactionLogs, entry]);
		await this.plugin.recordAuditRow(buildAuditRow({ transferId: id, rowKind: "terminal", savedAt: entry.savedAt,
			eventCount: 0, lastEventAt: info.failedAt, info }));
		if (!this.plugin.transactionLogLoadError) await this.hooks.writeDetails();
	}

	getObservedDuration(transfer: ActiveTransfer): number | null {
		this.finishObservation(transfer);
		return transfer.observedDurationMs ?? null;
	}

	finishObservation(transfer: ActiveTransfer) {
		if (transfer.timingPendingRecovery) return;
		if (transfer.observedDurationMs !== undefined) return;
		if (!hasRecordedOutcome(transfer.status)) return;
		const clock = this.clocks.get(transfer.transferId);
		const span = this.spans.get(`${transfer.transferId}:operation`);
		if (clock && span?.status === "running") {
			clock.stop(span, transfer.status === "completed" ? "completed" : "failed");
			transfer.observedDurationMs = span.endMs! - span.startMs!;
			for (const [key, pending] of this.spans) {
				if (key.startsWith(`${transfer.transferId}:`) && pending.status === "running") clock.stop(pending, "interrupted");
			}
		}
	}

	acceptTiming(record: TimingRecord) {
		if (!record || record.v !== 1 || typeof record.clockId !== "string" || typeof record.id !== "string"
			|| !Number.isSafeInteger(record.revision) || record.revision < 1) {
			this.plugin.logger.warn("Discarded malformed timing record"); return;
		}
		if (record.stage === "runtime_started" && record.instanceId !== undefined) {
			const transfers = [...this.plugin.activeTransfers.values(), ...this.plugin.persistedTransactionLogs
				.filter(entry => !this.plugin.activeTransfers.has(entry.transferId))
				.map(entry => ({ transferId: entry.transferId, timing: entry.summary?.timing as OperationTiming | undefined }))];
			for (const transfer of transfers) {
				if (!transfer.timing) continue;
				let changed = false;
				transfer.timing.records = transfer.timing.records.map(previous => {
					if (previous.instanceId !== record.instanceId || previous.status !== "running") return previous;
					changed = true;
					return { ...previous, status: "interrupted", endMs: null, executionMs: null, error: "Instance restarted before the stage finished" };
				});
				if (changed) this.hooks.onScheduleTimingWrite(transfer.transferId);
			}
			return;
		}
		const key = `${record.clockId}:${record.id}`;
		let storedMatch = false;
		for (const [id, stored] of this.plugin.platformStorage) {
			if (!this.isArtifactTiming(record, stored)) continue;
			const records = stored.timing?.records ?? [];
			const prior = records.find(value => value.clockId === record.clockId && value.id === record.id);
			if (!prior || prior.revision < record.revision) {
				stored.timing = { v: 1, records: mergeTiming(records, record) };
				this.hooks.onScheduleTimingWrite(id);
			}
			storedMatch = true;
		}
		const previous = this.pendingTiming.get(key);
		if (!previous || previous.record.revision < record.revision) this.pendingTiming.set(key, { record, received: Date.now() });
		let discarded = 0;
		for (const [id, value] of this.pendingTiming) {
			if (Date.now() - value.received > 300000 || this.pendingTiming.size > 10000) {
				this.pendingTiming.delete(id);
				discarded++;
			}
		}
		if (discarded) this.plugin.logger.warn(`Discarded ${discarded} unmatched timing records (five-minute age or 10000-record limit)`);
		for (const [id, transfer] of this.plugin.activeTransfers) {
			if (this.collectTiming(transfer)) this.hooks.onScheduleTimingWrite(id);
		}
		for (const entry of this.plugin.persistedTransactionLogs) {
			if (this.plugin.activeTransfers.has(entry.transferId)) continue;
			const transfer = { ...entry.transferInfo, transferId: entry.transferId,
				timing: entry.summary?.timing as OperationTiming | undefined } as ActiveTransfer;
			if (this.collectTiming(transfer)) {
				entry.summary = { ...entry.summary, timing: transfer.timing };
				this.hooks.onScheduleTimingWrite(entry.transferId);
			}
		}
		if (storedMatch) this.pendingTiming.delete(key);
	}

	collectTiming(transfer: ActiveTransfer): boolean {
		let changed = false;
		const stored = transfer.exportId ? this.plugin.platformStorage.get(transfer.exportId) : undefined;
		for (const record of stored?.timing?.records ?? []) {
			const prior = transfer.timing?.records.find(value => value.clockId === record.clockId && value.id === record.id);
			if (!prior || prior.revision < record.revision) {
				transfer.timing = { v: 1, records: mergeTiming(transfer.timing?.records ?? [], record) }; changed = true;
			}
		}
		for (const [key, { record }] of this.pendingTiming) {
			const direct = record.operationId === transfer.transferId;
			const sharedArtifact = stored && this.isArtifactTiming(record, stored);
			if (!direct && !sharedArtifact && record.operationId
				&& (this.plugin.activeTransfers.has(record.operationId) || this.plugin.platformStorage.has(record.operationId))) continue;
			const exportMatch = record.exportId && record.instanceId === transfer.sourceInstanceId
				&& (record.exportId === transfer.sourceExportId || `${record.instanceId}:${record.exportId}` === transfer.exportId);
			const clockMatch = transfer.timing?.records.some(existing => existing.clockId === record.clockId);
			// A retry starts a new controller clock before replacing the settled operation.
			// Keep its early records pending; late records on the old clock still belong to the old attempt.
			if (record.owner === "controller" && !clockMatch && transfer.observedDurationMs !== undefined
				&& this.clocks.get(transfer.transferId)?.clockId === record.clockId) continue;
			if (!direct && !exportMatch && !clockMatch) continue;
			const prior = transfer.timing?.records.find(value => value.clockId === record.clockId && value.id === record.id);
			if (!prior || prior.revision < record.revision) {
				transfer.timing = { v: 1, records: mergeTiming(transfer.timing?.records ?? [], record) }; changed = true;
			}
			this.pendingTiming.delete(key);
		}
		return changed;
	}

	captureStoredTiming(stored: StoredExport) {
		// A standalone export can consume source measurements before its artifact arrives.
		for (const transfer of this.plugin.activeTransfers.values()) {
			for (const record of transfer.timing?.records ?? []) {
				if (this.isArtifactTiming(record, stored)) stored.timing = { v: 1, records: mergeTiming(stored.timing?.records ?? [], record) };
			}
		}
		for (const [key, { record }] of this.pendingTiming) {
			if (!this.isArtifactTiming(record, stored)) continue;
			stored.timing = { v: 1, records: mergeTiming(stored.timing?.records ?? [], record) };
			this.pendingTiming.delete(key);
		}
	}

	scheduleTimingWrite(id: string) {
		if (this.timingWrites.has(id)) return;
		this.timingWrites.set(id, setTimeout(() => {
			this.timingWrites.delete(id);
			void this.flushTiming(id).catch(error => {
				this.hooks.reportDetailsFailure(error);
			});
		}, 250));
	}

	private async flushTiming(id: string) {
		if (this.plugin.platformStorage.has(id)) await this.plugin.persistStorage();
		const active = this.plugin.activeTransfers.get(id);
		if (active) await this.hooks.persistTransactionLog(id, false);
		else if (!this.plugin.transactionLogLoadError) {
			await this.hooks.writeDetails();
		}
		const summary = active ? this.hooks.buildDetailedTransferSummary(id, active)
			: this.plugin.persistedTransactionLogs.find(entry => entry.transferId === id)?.summary;
		if (summary) this.plugin.subscriptions.emitLogUpdate(id, {
			timestamp: new Date().toISOString(), timestampMs: Date.now(), elapsedMs: 0, deltaMs: 0,
			eventType: "timing_updated", message: "Profiling measurements updated", timing: summary.timing,
		});
	}

	startPhase(transferId: string, phaseName: string) {
		const labels: Record<string, string> = { transmission: "Import request round trip", validation: "Await destination completion", cleanup: "Source cleanup round trip" };
		const kind = phaseName === "validation" ? "wait" : "round-trip";
		this.spans.set(`${transferId}:${phaseName}`, this.clock(transferId).start(labels[phaseName] ?? phaseName, kind));
		const transfer = this.plugin.activeTransfers.get(transferId);
		if (transfer) {
			if (!transfer.phases) transfer.phases = {};
			transfer.phases[phaseName] = { startMs: Date.now() };
		}
	}

	endPhase(transferId: string, phaseName: string) {
		const span = this.spans.get(`${transferId}:${phaseName}`);
		if (span) this.clock(transferId).stop(span);
		const transfer = this.plugin.activeTransfers.get(transferId);
		if (transfer?.phases?.[phaseName]) {
			const phase = transfer.phases[phaseName];
			phase.endMs = Date.now();
			phase.durationMs = span?.endMs !== null && span?.endMs !== undefined ? span.endMs - span.startMs! : phase.endMs - phase.startMs;
			return phase.durationMs;
		}
		return 0;
	}
}
