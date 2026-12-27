import { randomUUID } from "node:crypto";
import { coercePlatformIndex, getErrorMessage } from "../../helpers.js";
import { reportSave, unreadableFile, type ControllerFileState } from "../storage/controller-files.js";
import { stackOf } from "../common/failure-log.js";
import type { ActiveTransfer, IControllerPlugin } from "../common/controller-types.js";
import { hasRecordedOutcome, isAdmissionSettled } from "../../shared/operation-lifecycle.js";
import type { TimingRecord } from "../../shared/timing.js";
import { createOperationRecord } from "./operation-record.js";
import { GATEWAY_PREFIX } from "../../shared/dto.js";
import { shownError, TransferRequestQueue, type QueueEntry, type QueuedTransferRequest } from "./transfer-request-queue.js";

export type TransferStartResult = {
	success: boolean; error?: string; transferId?: string; message?: string;
	safeToUnlockSource?: boolean;
};

type AdmissionHost = Pick<IControllerPlugin, "controller" | "logger" | "txLogger" | "gatewayConfig" | "platformTree"
	| "activeTransfers" | "pendingTransfers" | "recoveryReservations" | "isInstanceOnline" | "clusterPauseRefusal" | "autoPauseRefusal">
	& ControllerFileState;

export class TransferAdmission {
	readonly requestQueue: TransferRequestQueue;
	private queueWaits = new Map<string, TimingRecord>();
	private queueAdmissions = new Map<string, Promise<void>>();

	constructor(
		private readonly plugin: AdmissionHost,
		private readonly updateTransfer: (operation: ActiveTransfer) => void,
		run: (entry: QueueEntry) => Promise<void>,
		interrupted: (entry: QueueEntry) => Promise<void>,
	) {
		this.requestQueue = new TransferRequestQueue({
			run,
			interrupted,
			capacity: () => {
				const raw = this.plugin.controller?.config?.get("surface_export.max_inflight_transfers_per_instance");
				return raw === 2 ? 2 : 1;
			},
			busyInstances: () => {
				const owned = new Set([...this.requestQueue.entries.values()].map(entry => entry.operation));
				const busy = [...this.plugin.activeTransfers.values()].filter(operation => operation.status !== "queued" && (!owned.has(operation) || operation.timingPendingRecovery)
					&& !isAdmissionSettled(operation))
					.flatMap(operation => [operation.sourceInstanceId, operation.targetInstanceId]);
				for (const [id, pending] of this.plugin.pendingTransfers?.entries() || []) {
					const operation = this.plugin.activeTransfers.get(id);
					if (!operation || !owned.has(operation) || operation.timingPendingRecovery
						|| pending.sourceInstanceId !== operation.sourceInstanceId || pending.targetInstanceId !== operation.targetInstanceId
						|| hasRecordedOutcome(operation.status)) {
						busy.push(pending.sourceInstanceId, pending.targetInstanceId);
					}
				}
				busy.push(...(this.plugin.recoveryReservations?.keys() || []));
				return busy;
			},
			waiting: (entry, instanceId) => this.explainWait(entry.operation, instanceId),
			error: error => this.plugin.logger.error(`Transfer queue: ${getErrorMessage(error)}`),
			save: write => reportSave(this.plugin, "transferQueue", write),
		});
	}

	/** The queue looks ten times per second, so only a change is sent. */
	private explainWait(waiting: ActiveTransfer, instanceId?: number) {
		// The page has its own notice for a queue that cannot be saved. Another reason beside it would be wrong.
		const reason = instanceId === undefined ? undefined : this.busyReason(waiting, instanceId);
		if (waiting.queueReason === reason) return;
		waiting.queueReason = reason;
		this.updateTransfer(waiting);
	}

	private busyReason(waiting: ActiveTransfer, instanceId: number): string {
		const here = (transfer: { sourceInstanceId: number; targetInstanceId: number }) =>
			transfer.sourceInstanceId === instanceId || transfer.targetInstanceId === instanceId;
		const operations = [...this.plugin.activeTransfers.values()].filter(operation => !isAdmissionSettled(operation));
		const ahead = operations.slice(0, operations.indexOf(waiting));
		const ship = operations.find(operation => here(operation) && operation.status !== "queued")?.platformName
			?? [...this.plugin.pendingTransfers?.values() ?? []].find(here)?.sourcePlatformName ?? ahead.find(here)?.platformName;
		return `Server "${this.plugin.platformTree.resolveInstanceName(instanceId) ?? instanceId}" ${
			this.plugin.recoveryReservations?.has(instanceId) ? "has started and still checks its platforms" : ship ? `is busy with "${ship}"` : "is busy"}.`;
	}

	release(id: string) {
		const clock = this.plugin.txLogger.clock(id);
		const span = this.queueWaits.get(id);
		if (span) clock.stop(span);
		this.queueWaits.delete(id);
		return clock;
	}

	linkRefusal(sourceInstanceId: number, targetInstanceId: number): string | null {
		const gateways = this.plugin.gatewayConfig;
		return gateways ? gateways.transferRefusal(sourceInstanceId, targetInstanceId) : "Gateway links are not loaded yet; retry in a moment.";
	}

	/** The queue journal has its own check: only that file shows whether an export was already sent. */
	unreadableFileRefusal(): string | null {
		return unreadableFile(this.plugin, "openTransfers") ?? unreadableFile(this.plugin, "platformHistories");
	}

	/** The source checks the ship again before it locks it, so a list that cannot be read refuses nothing here. */
	private async shipRefusal(request: QueuedTransferRequest): Promise<string | null> {
		const { platforms } = await this.plugin.platformTree.requestInstancePlatforms(request.sourceInstanceId, request.forceName || "player");
		const refusal = platforms.find(platform => platform.platformIndex === request.sourcePlatformIndex)?.transferRefusal;
		return typeof refusal === "string" && refusal ? refusal : null;
	}

	/** The destination checks the place again before it creates a ship, so an answer that cannot be read refuses nothing here. */
	private async lockedPlaceRefusal(targetInstanceId: number, place: string | null | undefined): Promise<string | null> {
		// The destination unlocks the Gateway by itself.
		if (!place || place.startsWith(GATEWAY_PREFIX)) return null;
		const location = await this.plugin.platformTree.findSpaceLocation(targetInstanceId, place);
		if (!location || location.planet || location.unlocked) return null;
		return `"${place}" is not unlocked on server "${this.plugin.platformTree.resolveInstanceName(targetInstanceId) ?? targetInstanceId}", `
			+ "so a ship cannot arrive there. Choose another place, or unlock it on that server first.";
	}

	async admit(request: QueuedTransferRequest): Promise<TransferStartResult> {
		const reject = async (error: string) => {
			const id = `request:${randomUUID()}`;
			try {
				this.plugin.txLogger.beginObservation(id);
				await this.plugin.txLogger.rejectObservation(id, { ...request }, error);
			} catch (timingError) {
				this.plugin.logger.warn(`Rejected-request profiling failed: ${getErrorMessage(timingError)}`);
			}
			return { success: false, error };
		};
		const source = this.plugin.controller.instances.get(request.sourceInstanceId);
		const target = this.plugin.controller.instances.get(request.targetInstanceId);
		if (!source || source.isDeleted || !target || target.isDeleted || source.id === target.id
			|| coercePlatformIndex(request.sourcePlatformIndex) === null) return reject("Invalid source, destination or platform");
		if (!this.plugin.isInstanceOnline(source.id) || !this.plugin.isInstanceOnline(target.id)) return reject("Both instances must be online to queue a transfer");
		const queued = this.requestQueue.find(request);
		const clusterPaused = queued && !isAdmissionSettled(queued.operation) ? null : this.plugin.clusterPauseRefusal?.([source.id, target.id]);
		if (clusterPaused) return reject(`${clusterPaused} Nothing was locked or exported.`);
		for (const [instanceId, role] of [[source.id, "source"], [target.id, "destination"]] as const) {
			const refusal = await this.plugin.autoPauseRefusal(instanceId, role);
			if (refusal) return reject(`${refusal} Nothing was locked or exported.`);
		}
		if (!this.requestQueue.find(request)) {
			const refusal = await this.shipRefusal(request) ?? await this.lockedPlaceRefusal(target.id, request.targetPlanet);
			if (refusal) return reject(`${refusal} Nothing was locked or exported.`);
		}
		const existing = this.requestQueue.find(request);
		if (existing) {
			if (request.sourcePlatformUid && existing.request.sourcePlatformUid !== request.sourcePlatformUid) {
				return reject("Source platform identity changed; refresh before transferring");
			}
			if (existing.request.targetInstanceId !== request.targetInstanceId || (existing.request.targetPlanet ?? null) !== (request.targetPlanet ?? null)) {
				return reject("This platform is already queued or transferring to another destination");
			}
			try { await this.queueAdmissions.get(existing.id); }
			catch (error) { return { success: false, error: getErrorMessage(error) }; }
			return { success: true, transferId: existing.operation.transferId, message: "Transfer already queued or active" };
		}
		const pausedSinceCheck = this.plugin.clusterPauseRefusal?.([source.id, target.id]);
		if (pausedSinceCheck) return reject(`${pausedSinceCheck} Nothing was locked or exported.`);
		const unreadable = this.requestQueue.admissionError ?? this.unreadableFileRefusal();
		if (unreadable) return reject(`${unreadable} Nothing was locked or exported.`);
		const unlinked = this.linkRefusal(source.id, target.id);
		if (unlinked) return reject(`${unlinked} Nothing was locked or exported.`);
		if ([...this.plugin.activeTransfers.values()].some(operation => operation.sourceInstanceId === source.id
			&& operation.platformIndex === request.sourcePlatformIndex && operation.forceName === (request.forceName || "player")
			&& !hasRecordedOutcome(operation.status))) {
			return reject("This platform already has an active transfer");
		}
		const observationId = `request:${randomUUID()}`;
		try {
			request = { ...request, sourcePlatformUid: await this.plugin.platformTree.resolvePlatformUid(source.id,
				request.sourcePlatformIndex, request.forceName || "player", request.sourcePlatformUid) };
		} catch (error) { return reject(getErrorMessage(error)); }
		if (this.requestQueue.find(request)) return this.admit(request);
		this.plugin.txLogger.beginObservation(observationId);
		const operation = createOperationRecord("transfer", { operationId: observationId, status: "queued",
			platformName: request.platformName || `Platform #${request.sourcePlatformIndex}`, platformIndex: request.sourcePlatformIndex,
			platformUid: request.sourcePlatformUid,
			sourceInstanceId: source.id, targetInstanceId: target.id, forceName: request.forceName || "player",
			resolveInstanceName: id => this.plugin.platformTree.resolveInstanceName(id) });
		this.plugin.activeTransfers.set(observationId, operation);
		this.queueWaits.set(observationId, this.plugin.txLogger.clock(observationId).start("Transfer queue wait", "wait"));
		this.plugin.txLogger.logTransactionEvent(observationId, "transfer_queued", "Waiting for source and destination instances", {});
		try {
			const admission = this.requestQueue.add({ id: observationId, request: { ...request }, operation });
			this.queueAdmissions.set(observationId, admission);
			await admission;
			this.updateTransfer(operation);
			return { success: true, transferId: observationId, message: "Transfer queued" };
		} catch (error) {
			const span = this.queueWaits.get(observationId);
			if (span) this.plugin.txLogger.clock(observationId).stop(span, "failed");
			this.queueWaits.delete(observationId);
			this.plugin.logger.error(`Transfer ${observationId} was not queued: ${stackOf(error)}`);
			operation.status = "failed"; operation.error = shownError(error); operation.failedAt = Date.now();
			this.updateTransfer(operation);
			await this.plugin.txLogger.persistTransactionLog(observationId);
			return { success: false, error: operation.error };
		} finally {
			this.queueAdmissions.delete(observationId);
		}
	}
}
