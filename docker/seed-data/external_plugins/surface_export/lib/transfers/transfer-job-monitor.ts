import { performance } from "node:perf_hooks";
import { wait } from "@clusterio/lib";
import {
	buildPayloadMetrics,
	DEFAULT_VALIDATION_TIMEOUT_SECONDS,
	getErrorMessage,
	makeCanonicalTransferId,
	MAX_VALIDATION_TIMEOUT_SECONDS,
	MIN_VALIDATION_TIMEOUT_SECONDS,
	normalizeExportMetrics,
	parseCanonicalTransferId,
} from "../../helpers.js";
import { isDestinationJobPending, isJobObservationPending, isSourceJobPending } from "../../shared/operation-lifecycle.js";
import type { JobStatus, JobStatusBatch } from "../../shared/job-status.js";
import type { ExportMetrics, SimpleResponse, TransferValidationEvent } from "../../messages.js";
import type { ActiveTransfer, IControllerPlugin, StoredExport } from "../common/controller-types.js";
import { FailureLog, stackOf } from "../common/failure-log.js";
import { timed } from "../history/timing.js";
import { readImportReport } from "./import-report.js";
import { JobObserver } from "./job-observer.js";

export class JobObservationStopped extends Error {}

export function mergeExportMetrics(
	storedMetrics: ExportMetrics | null | undefined,
	runtimeMetrics: Record<string, unknown> | null | undefined,
) {
	const merged = {
		...normalizeExportMetrics((storedMetrics || null) as Record<string, unknown> | null),
		...normalizeExportMetrics(runtimeMetrics || null),
	};
	return Object.keys(merged).length ? merged : null;
}

export interface JobMonitorHost {
	isStopped(): boolean;
	updateTransfer(transfer: ActiveTransfer): void;
	pruneOldTransfers(): void;
	observeJobs(): Promise<void>;
	recoverExportArtifact(transfer: ActiveTransfer, epoch: string): Promise<void>;
	hasInterruptedSource(transferId: string): boolean;
	reconcileInterruptedSource(transfer: ActiveTransfer): Promise<void>;
	handleTransferValidation(event: TransferValidationEvent): Promise<void>;
}

/**
 * Polls active source/destination Lua jobs, recovers retained export artifacts after
 * interrupted delivery, arms validation observation timeouts, and closes orphaned uploads.
 */
export class TransferJobMonitor {
	readonly observer: JobObserver;
	readonly observationDue = new Map<string, number>();
	readonly restoredExports = new Set<string>();
	private readonly exportReads = new Map<string, { epoch: string; error?: string }>();
	private readonly failures = new FailureLog();

	constructor(
		private readonly plugin: IControllerPlugin,
		private readonly messages: typeof import("../../messages.js"),
		private readonly host: JobMonitorHost,
	) {
		this.observer = new JobObserver(async (instanceId, jobs) => {
			if (!this.plugin.isInstanceOnline(instanceId)) {
				return {
					version: 1,
					epoch: "",
					observedTick: 0,
					jobs: jobs.map(ref => ({ ...ref, state: "unavailable" as const, error: "Instance is offline or unknown" })),
				};
			}
			return this.plugin.controller.sendTo({ instanceId }, new this.messages.JobsStatusRequest(jobs));
		});
	}

	forget(transferId: string) {
		this.observationDue.delete(transferId);
		this.observer.forget(transferId);
	}

	async observeUnconfirmedExport(operation: ActiveTransfer, reason: string) {
		if (operation.status !== "in_progress") return;
		this.restoredExports.add(operation.transferId);
		operation.jobObservation = { state: "unavailable", message: "Status unavailable", reason };
		this.host.updateTransfer(operation);
		await this.plugin.txLogger.persistTransactionLog(operation.transferId);
	}

	async completeStoredExport(operation: ActiveTransfer, stored: StoredExport, recovered = false): Promise<void> {
		operation.platformName = stored.platformName || operation.platformName;
		operation.exportId = stored.exportId;
		operation.sourceInstanceId = stored.instanceId;
		operation.sourceInstanceName = this.plugin.platformTree.resolveInstanceName(stored.instanceId);
		operation.exportMetrics = mergeExportMetrics(stored.exportMetrics, { ...operation.exportMetrics });
		operation.payloadMetrics = buildPayloadMetrics(stored.exportData || {}).payloadMetrics;
		operation.artifactSizeBytes = stored.size ?? operation.artifactSizeBytes ?? null;
		operation.status = "completed";
		operation.completedAt = Date.now();
		delete operation.jobObservation;
		if (recovered) delete operation.observedDurationMs;
		this.plugin.txLogger.logTransactionEvent(operation.transferId, "export_completed",
			recovered ? `Stored export confirmed after interrupted observation: ${stored.exportId}` : `Export ready for download: ${stored.exportId}`, {
				exportId: stored.exportId, durationMs: recovered ? null : this.plugin.txLogger.getObservedDuration(operation),
				exportMetrics: operation.exportMetrics, payloadMetrics: operation.payloadMetrics,
			});
		this.host.updateTransfer(operation);
		await this.plugin.txLogger.persistTransactionLog(operation.transferId);
		this.restoredExports.delete(operation.transferId);
		this.host.pruneOldTransfers();
	}

	async recoverExportArtifact(transfer: ActiveTransfer, epoch: string) {
		if (!transfer.sourceExportId || !epoch || !this.plugin.isInstanceOnline(transfer.sourceInstanceId)) return;
		const exportId = makeCanonicalTransferId(transfer.sourceInstanceId, transfer.sourceExportId);
		if (this.plugin.platformStorage.has(exportId)) return;
		let read = this.exportReads.get(transfer.transferId);
		const current = () => !this.host.isStopped() && this.exportReads.get(transfer.transferId) === read
			&& this.plugin.activeTransfers.get(transfer.transferId) === transfer
			&& isSourceJobPending(transfer.status)
			&& this.plugin.isInstanceOnline(transfer.sourceInstanceId)
			&& (!transfer.jobObservation?.epoch || transfer.jobObservation.epoch === epoch);
		if (read?.epoch !== epoch) {
			read = { epoch };
			this.exportReads.set(transfer.transferId, read);
			try {
				const response = await timed("Retained export retrieval round trip", "round-trip", () =>
					this.plugin.controller.sendTo({ instanceId: transfer.sourceInstanceId },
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
				this.plugin.logger.warn(`Retained export ${exportId} could not be recovered: ${read.error}`);
			}
		}
		if (current() && read?.error && transfer.jobObservation && !this.plugin.platformStorage.has(exportId)) {
			transfer.jobObservation.message = "Export completed; payload unavailable";
			transfer.jobObservation.reason = read.error;
			this.host.updateTransfer(transfer);
		}
	}

	async waitForStoredExport(exportId: string) {
		const identity = parseCanonicalTransferId(exportId);
		for (;;) {
			if (this.host.isStopped()) throw new JobObservationStopped("Controller stopped observing; source ownership remains unresolved");
			const stored = this.plugin.platformStorage.get(exportId);
			if (stored) return stored;
			await this.host.observeJobs();
			const source = [...this.plugin.activeTransfers.values()].find(t => t.exportId === exportId
				|| (identity && t.sourceInstanceId === identity.sourceInstanceId && t.sourceExportId === identity.sourceJobId));
			if (source?.jobObservation?.state === "failed") throw new Error(source.jobObservation.reason || "Source export job failed");
			await wait(500);
		}
	}

	getValidationTimeoutMs(): number {
		let raw: unknown;
		try {
			raw = this.plugin.controller.config?.get("surface_export.transfer_validation_timeout_seconds");
		} catch (err: unknown) {
			this.plugin.logger.error(
				`Reading surface_export.transfer_validation_timeout_seconds threw (${getErrorMessage(err)}) — `
				+ `using the default ${DEFAULT_VALIDATION_TIMEOUT_SECONDS}s`);
			return DEFAULT_VALIDATION_TIMEOUT_SECONDS * 1000;
		}
		const seconds = Number(raw);
		if (!Number.isFinite(seconds) || seconds <= 0) {
			if (raw !== undefined && raw !== null) {
				this.plugin.logger.warn(
					`surface_export.transfer_validation_timeout_seconds=${String(raw)} is not a positive `
					+ `number — using the default ${DEFAULT_VALIDATION_TIMEOUT_SECONDS}s`);
			}
			return DEFAULT_VALIDATION_TIMEOUT_SECONDS * 1000;
		}
		const floored = Math.floor(seconds);
		const clamped = Math.min(MAX_VALIDATION_TIMEOUT_SECONDS, Math.max(MIN_VALIDATION_TIMEOUT_SECONDS, floored));
		if (clamped !== floored) {
			this.plugin.logger.warn(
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

	async observeInBackground() {
		try {
			await this.host.observeJobs();
			this.failures.worked("observe");
		} catch (error) {
			if (this.failures.isNew("observe", error)) this.plugin.logger.error(`Job observation failed: ${stackOf(error)}`);
		}
	}

	async observeJobs(): Promise<void> {
		for (const id of this.exportReads.keys()) {
			const transfer = this.plugin.activeTransfers.get(id);
			if (!transfer || !isSourceJobPending(transfer.status)) this.exportReads.delete(id);
		}
		if (this.host.isStopped()) return;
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
				this.forget(transfer.transferId);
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
					? (t.sourceExportId ? { jobId: t.sourceExportId } : { operationId: t.transferId })
					: { operationId: t.transferId, jobId: t.destinationJobId }));
				if (!response) return;
				batch = response;
				requested = response.requested;
			} catch (error) {
				batch = { version: 1, epoch: "", observedTick: 0, jobs: transfers.map(t => ({ jobId: t.sourceExportId || undefined, operationId: t.transferId, state: "unavailable", error: getErrorMessage(error) })) };
			}
			for (const transfer of transfers) {
				if (requested && !requested.some(ref => ref.operationId === transfer.transferId
					|| (ref.jobId && ref.jobId === transfer.sourceExportId))) continue;
				if (this.plugin.activeTransfers.get(transfer.transferId) !== transfer || !isJobObservationPending(transfer.status)) continue;
				const status = batch.jobs.find(job => isSourceJobPending(transfer.status)
					? (transfer.sourceExportId ? job.jobId === transfer.sourceExportId : job.operationId === transfer.transferId)
					: job.operationId === transfer.transferId) || { state: "unavailable" as const };
				if (isSourceJobPending(transfer.status) && !transfer.sourceExportId
					&& status.jobId && status.operationId === transfer.transferId && status.state !== "unavailable") {
					transfer.sourceExportId = status.jobId;
					await this.plugin.txLogger.persistTransactionLog(transfer.transferId);
				}
				if (this.host.hasInterruptedSource(transfer.transferId) && transfer.sourceExportId
					&& ["completed", "failed"].includes(status.state)) {
					await this.host.reconcileInterruptedSource(transfer);
					continue;
				}
				const observation = this.observer.observe(transfer.transferId, { ...status, epoch: batch.epoch }, this.getValidationTimeoutMs());
				if (JSON.stringify(transfer.jobObservation) !== JSON.stringify(observation)) {
					transfer.jobObservation = observation;
					this.host.updateTransfer(transfer);
				}
				const report = status.completion ? readImportReport(status.completion, instanceId) : null;
				if (isSourceJobPending(transfer.status) && transfer.sourceExportId && status.state === "completed") {
					await this.host.recoverExportArtifact(transfer, batch.epoch);
				}
				if (this.restoredExports.has(transfer.transferId) && status.state === "failed") {
					transfer.status = "failed";
					transfer.failedAt = Date.now();
					transfer.error = status.error || "Source export job failed";
					this.plugin.txLogger.logTransactionEvent(transfer.transferId, "export_failed", "Source export failure confirmed after controller restart", { error: transfer.error });
					this.host.updateTransfer(transfer);
					await this.plugin.txLogger.persistTransactionLog(transfer.transferId);
					this.restoredExports.delete(transfer.transferId);
				} else if (transfer.operationType === "transfer" && report?.kind === "transfer" && report.hasVerdict
					&& report.event.transferId === transfer.transferId && report.event.sourceInstanceId === transfer.sourceInstanceId) {
					await this.host.handleTransferValidation(new this.messages.TransferValidationEvent(report.event));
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
				this.plugin.logger.warn(`Import ${operationId} was not closed: ${getErrorMessage(error)}`);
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
		this.plugin.txLogger.logTransactionEvent(operationId, "import_closed_unknown", upload.error, {});
		await this.plugin.txLogger.persistTransactionLog(operationId);
		// A late report during the save has already recorded the real result.
		if (upload.status !== "unknown") return refuse(arrived);
		// Only an open upload reserves its server. The history keeps this one.
		this.plugin.activeTransfers.delete(operationId);
		this.forget(operationId);
		this.host.updateTransfer(upload);
		return { success: true };
	}
}
