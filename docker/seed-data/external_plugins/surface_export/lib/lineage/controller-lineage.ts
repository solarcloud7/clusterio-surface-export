import type { Request } from "@clusterio/lib";
import type { ControllerPlugin } from "../../controller.js";
import { getErrorMessage, parseCanonicalTransferId } from "../../helpers.js";
import * as messages from "../../messages.js";
import { fileProblemText } from "../storage/controller-files.js";
import { snapshotState } from "../storage/export-storage.js";
import { FailureLog } from "../common/failure-log.js";
import type { ResolverHost } from "./lineage-resolution.js";
import { RELEASING_RESOLUTIONS } from "../../shared/lineage-resolution.js";
import { classifyPlatform, lineageKey, type ClassifyContext, type ControllerHints, type LineageVerdict, type PlatformFacts, type Presence } from "./lineage-classifier.js";
import { hasUnresolvedPlatformOwnership } from "../../shared/operation-lifecycle.js";

type LineageState = Pick<ControllerPlugin, "controller" | "logger" | "lineageRegistry" | "recoveryReservations"
	| "activeTransfers" | "pendingTransfers" | "persistedTransactionLogs" | "auditIndex" | "platformStorage" | "isInstanceOnline"
	| "storageLoadError" | "savedExports" | "exportWritesRunning">;

// Startup classification and manual resolution must use the same ownership evidence.
// Read through the host because retention and registry loads can replace the collections.
export class ControllerLineage implements ResolverHost {
	private readonly failures = new FailureLog();

	constructor(private readonly host: LineageState) {}

	get lineageRegistry() { return this.host.lineageRegistry; }
	get pendingTransfers() { return this.host.pendingTransfers; }
	get activeTransfers() { return this.host.activeTransfers; }
	get platformStorage() { return this.host.platformStorage; }
	get recoveryReservations() { return this.host.recoveryReservations; }
	get logger() { return this.host.logger; }
	get storageLoadError() { return this.host.storageLoadError; }

	snapshotState(exportId: string) { return snapshotState(this.host, exportId); }
	isInstanceOnline(id: number) { return this.host.isInstanceOnline(id); }

	instanceIds() {
		return [...this.host.controller.instances.values()]
			.filter(instance => !instance.isDeleted && instance.config.get("surface_export.load_plugin") !== false)
			.map(instance => instance.id);
	}

	knownInstanceIds() {
		return [...this.host.controller.instances.values()].filter(instance => !instance.isDeleted).map(instance => instance.id);
	}

	async send<Req, Res>(instanceId: number, request: Request<Req, Res>): Promise<Res> {
		const reply = this.host.controller.sendTo({ instanceId }, request);
		if (!reply) throw new Error("Expected a response to the lineage request");
		return reply;
	}

	async handleLineageClassifyRequest(request: messages.LineageClassifyRequest, source?: { id: number }) {
		if (!source || source.id !== request.instanceId) throw new Error("Recovery instance identity mismatch");
		const session = this.recoveryReservations.get(request.instanceId);
		if (!session || session.epoch !== request.epoch) throw new Error("Recovery session changed; restart the instance");
		if (this.lineageRegistry.loadError) throw new Error(this.lineageRegistry.loadError);
		const context: ClassifyContext = { instanceId: request.instanceId, epoch: request.epoch, mode: session.mode, allowAdoption: session.allowAdoption };
		const counts = new Map<string, number>();
		for (const platform of request.platforms) {
			if (platform.lineage) counts.set(platform.lineage, (counts.get(platform.lineage) ?? 0) + 1);
		}
		const resolving = new Set(this.lineageRegistry.listResolutions().filter(record => record.status === "in_progress")
			.flatMap(record => [[record.instanceId, record.platformIndex], [record.deleteInstanceId, record.deletePlatformIndex]])
			.filter(([instanceId]) => instanceId === request.instanceId).map(([, platformIndex]) => platformIndex));
		const hints = (platform: PlatformFacts): ControllerHints => ({
			inTransit: this.lineageInTransit(platform.lineage) || resolving.has(platform.platformIndex),
			ownerJobId: this.owningSourceJob(request.instanceId, platform),
			historyMatch: this.completedTransferFrom(request.instanceId, platform.platformUid),
			duplicateLocal: platform.lineage !== null && (counts.get(platform.lineage) ?? 0) > 1,
		});
		const wanted = new Map<number, Set<string>>();
		for (const platform of request.platforms) {
			const key = lineageKey(platform, request.epoch);
			const verdict = classifyPlatform(platform, hints(platform), key ? this.lineageRegistry.get(key) : undefined, undefined, context);
			if (verdict.presenceNeeded !== undefined && verdict.lineage) {
				const lineages = wanted.get(verdict.presenceNeeded) ?? new Set<string>();
				lineages.add(verdict.lineage);
				wanted.set(verdict.presenceNeeded, lineages);
			}
		}
		const presence = await this.lineagePresence(wanted);
		const classified = this.lineageRegistry.update(draft => {
			// A newer boot may have taken ownership while this update waited for the registry writer.
			if (this.recoveryReservations.get(request.instanceId)?.epoch !== request.epoch) {
				throw new Error("Recovery session changed; restart the instance");
			}
			const verdicts: LineageVerdict[] = request.platforms.map(platform => {
				const key = lineageKey(platform, request.epoch);
				const entry = key ? draft.get(key) : undefined;
				const verdict = classifyPlatform(platform, hints(platform), entry, entry && key ? presence.get(`${entry.instanceId}\u0000${key}`) : undefined, context);
				const record = { platformName: platform.platformName ?? "", forceName: platform.forceName ?? "player", updatedAt: Date.now() };
				if (verdict.claim && verdict.lineage) {
					draft.set(verdict.lineage, { ...record, instanceId: request.instanceId, generation: 0, lastExportId: null, source: "claim" });
				}
				if (verdict.adopt && verdict.lineage && verdict.adoptGeneration !== undefined && verdict.adoptGeneration !== entry?.generation) {
					draft.set(verdict.lineage, { ...record, instanceId: request.instanceId, generation: verdict.adoptGeneration, lastExportId: null, source: "resolution",
						adoption: { epoch: request.epoch, platformUid: platform.platformUid!, generation: verdict.generation!, holderInstanceId: verdict.holderInstanceId! } });
				}
				return verdict;
			});
			const quarantined = verdicts.filter(verdict => !["normal", "unchanged"].includes(verdict.verdict) && !verdict.adopt).length;
			if (quarantined) this.logger.warn(`Instance ${request.instanceId} startup recovery: ${quarantined} platform(s) are not released by lineage classification`);
			return { verdicts };
		});
		try {
			const result = await classified;
			this.failures.worked("save");
			return result;
		} catch (error: unknown) {
			// Only a failed write has a code. The other errors are written for people.
			if (typeof (error as NodeJS.ErrnoException).code !== "string") throw error;
			if (this.failures.isNew("save", error)) this.logger.error(`The startup check of instance ${request.instanceId} could not be saved: ${getErrorMessage(error)}`);
			throw new Error(`The startup check of this server is unavailable. ${fileProblemText("platformHistories", "unsaved")} After that, restart this server if it stays blocked.`);
		}
	}

	hasLineageHistory(): boolean {
		const advanced = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
		const committed = (record: { lineage?: string | null; status?: string | null; operationType?: string | null } | undefined) =>
			typeof record?.lineage === "string" && record.lineage !== "" && record.status === "completed" && (record.operationType ?? "transfer") === "transfer";
		return [...this.pendingTransfers.values()].some(intent => advanced(intent.lineageGeneration))
			|| [...this.activeTransfers.values()].some(transfer => advanced(transfer.lineageGeneration) || committed(transfer))
			|| this.host.persistedTransactionLogs.some(log => committed(log.transferInfo))
			|| [...this.host.auditIndex.values()].some(committed)
			|| [...this.platformStorage.values()].some(stored => advanced(stored.exportData?.generation));
	}

	lineageInTransit(lineage: string | null): boolean {
		if (!lineage) return false;
		return [...this.pendingTransfers.values()].some(intent => intent.lineage === lineage)
			|| [...this.activeTransfers.values()].some(transfer => transfer.lineage === lineage && hasUnresolvedPlatformOwnership(transfer))
			|| (this.lineageRegistry?.listResolutions() ?? []).some(record => record.status === "in_progress" && record.lineage === lineage
				&& RELEASING_RESOLUTIONS.has(record.action) && !(record.action === "new_platform" && record.step === "admitted"));
	}

	owningSourceJob(instanceId: number, platform: PlatformFacts): string | null {
		const owners = new Set<string>();
		const consider = (sourceInstanceId: number, platformIndex: number | undefined, lineage: string | null | undefined, job: string | null | undefined,
			platformUid: unknown) => {
			if (sourceInstanceId !== instanceId) return;
			const uidDiffers = typeof platformUid === "string" && platform.platformUid !== null && platformUid !== platform.platformUid;
			const matches = platform.lineage && lineage ? lineage === platform.lineage : platformIndex === platform.platformIndex && !uidDiffers;
			if (matches) owners.add(job || "");
		};
		for (const intent of this.pendingTransfers.values()) {
			const stored = intent.exportId ? this.platformStorage?.get(intent.exportId) : undefined;
			consider(intent.sourceInstanceId, intent.sourcePlatformIndex, intent.lineage,
				intent.sourceExportId || parseCanonicalTransferId(intent.transferId)?.sourceJobId, stored?.exportData?.platform_uid);
		}
		for (const transfer of this.activeTransfers.values()) {
			if (transfer.operationType !== "transfer" || !hasUnresolvedPlatformOwnership(transfer) || this.pendingTransfers.has(transfer.transferId)) continue;
			consider(transfer.sourceInstanceId, transfer.platformIndex, transfer.lineage, transfer.sourceExportId, transfer.platformUid);
		}
		const [owner] = owners;
		return owners.size === 1 && owner ? owner : null;
	}

	completedTransferFrom(instanceId: number, platformUid: string | null): boolean {
		if (!platformUid) return false;
		const completed = (record: { operationType?: string | null; sourceInstanceId?: number | null; platformUid?: string | null; status?: string | null } | undefined) =>
			record !== undefined && (record.operationType ?? "transfer") === "transfer" && record.sourceInstanceId === instanceId
				&& record.platformUid === platformUid && record.status === "completed";
		return [...this.activeTransfers.values()].some(completed)
			|| this.host.persistedTransactionLogs.some(log => completed(log.transferInfo))
			|| [...this.host.auditIndex.values()].some(completed);
	}

	transferIntoTrip(instanceId: number, lineage: string | null, generation: number | null): string | null {
		if (!lineage || generation === null || generation < 1) return null;
		type Info = { transferId?: string | null; operationType?: string | null; targetInstanceId?: number | null; lineage?: string | null;
			lineageGeneration?: number | null; status?: string | null; completedAt?: number | null };
		const records: Array<Info | undefined> = [...this.activeTransfers.values(), ...this.host.persistedTransactionLogs.map(log => log.transferInfo),
			...this.host.auditIndex.values()];
		let best: { transferId: string; completedAt: number } | null = null;
		for (const record of records) {
			if (!record?.transferId || (record.operationType ?? "transfer") !== "transfer" || record.targetInstanceId !== instanceId
				|| record.lineage !== lineage || record.lineageGeneration !== generation - 1 || record.status !== "completed") continue;
			const completedAt = record.completedAt ?? 0;
			if (!best || completedAt > best.completedAt) best = { transferId: record.transferId, completedAt };
		}
		return best?.transferId ?? null;
	}

	async lineagePresence(wanted: Map<number, Set<string>>): Promise<Map<string, Presence>> {
		const results = new Map<string, Presence>();
		await Promise.all([...wanted].map(async ([holder, requested]) => {
			const lineages = [...requested];
			const mark = (presence: Presence) => { for (const lineage of lineages) results.set(`${holder}\u0000${lineage}`, presence); };
			if (!this.isInstanceOnline(holder)) {
				mark({ state: "unknown", reason: `Holder instance ${holder} is offline or reconciling` });
				return;
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const reply = await Promise.race([
					this.send(holder, new messages.LineagePresenceRequest({ lineages })),
					new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Presence request timed out")), 10_000); }),
				]);
				for (const lineage of lineages) {
					const answer = reply?.success === true && Array.isArray(reply.lineages) ? reply.lineages.find(item => item?.lineage === lineage) : undefined;
					results.set(`${holder}\u0000${lineage}`, typeof answer?.present !== "boolean"
						? { state: "unknown", reason: `Holder instance ${holder} gave no answer for this lineage` }
						: answer.present ? { state: "present", ...(typeof answer.generation === "number" && Number.isSafeInteger(answer.generation) ? { generation: answer.generation } : {}),
							...(typeof answer.passengers === "number" && Number.isSafeInteger(answer.passengers) ? { passengers: answer.passengers } : {}) }
							: { state: "absent" });
				}
			} catch (error: unknown) {
				const reason = `Presence check on instance ${holder} failed: ${getErrorMessage(error)}`;
				this.logger.warn(`${reason}; the restored copies stay quarantined`);
				mark({ state: "unknown", reason });
			} finally {
				if (timer) clearTimeout(timer);
			}
		}));
		return results;
	}
}
