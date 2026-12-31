import { UnavailableError, type Logger } from "@clusterio/lib";
import type { Instance } from "@clusterio/host";
import type { LuaInterface } from "./lua-interface.js";
import type { SourceRetirementJournal, SourceRetirement } from "../transfers/source-retirement-journal.js";
import { journalHubMatch } from "../transfers/source-retirement-journal.js";
import type { LineageVerdict, PlatformFacts } from "../lineage/lineage-classifier.js";
import { isGeneration, isLineage } from "../lineage/lineage-registry.js";
import { recoveryMode, type InstanceRecoveryStatus, type RecoveryNotice } from "../../shared/recovery.js";
import { configuredPlanets } from "../../shared/planets.js";
import * as messages from "../../messages.js";
import { getErrorMessage, isSessionLostError } from "../../helpers.js";

export const PLANET_REPORT_RETRY_MS = 10_000;
export const PLANET_REPORT_MAX_RETRY_MS = 300_000;
export const retryPause = (failures: number) => Math.min(PLANET_REPORT_RETRY_MS * 2 ** (failures - 1), PLANET_REPORT_MAX_RETRY_MS);

type LineagePresence = NonNullable<ReturnType<typeof messages.LineagePresenceRequest.Response.fromJSON>["lineages"]>[number];
type LuaList<T> = T[] | Record<string, T>; // an empty list of the game arrives as {}

/** What the game answers when it accepts a step of the startup check. */
export interface SourceRecoveryReplies {
	begin: { platforms?: LuaList<Record<string, unknown>> };
	reconcile: { quarantined?: boolean; notice?: RecoveryNotice };
	finish: { quarantined?: number };
	identity: { missing: true } | { missing?: undefined; platformUid: string; surfaceIndex: number; lineage?: string; generation?: number; hubUnitNumber?: number };
	presence: { lineages?: LuaList<LineagePresence> };
}

export interface InstanceRecoveryHost {
	readonly instance?: Instance;
	readonly i?: Instance;
	readonly logger: Logger;
	lua: LuaInterface;
	retirementJournal: SourceRetirementJournal;
	retirementLoadError?: string;
	timingEpoch: string;
	recoveryStatus?: InstanceRecoveryStatus;
	startupCheck?: { interrupted: boolean; controllerBack: boolean };
	startupCheckFailures: number;
	endStartupPause: (() => void) | null;
	appliedPlanets: string[] | null;
	cfg<T = unknown>(key: string): T;
	assertRecoveryRuntime(epoch: string): void;
	handlePlatformStateChanged(data: Record<string, unknown>): Promise<void>;
	reconcileSourceRetirements(epoch: string): Promise<void>;
	sourceRecoveryCall<Action extends keyof SourceRecoveryReplies>(action: Action, ...args: Array<string | number | boolean | null>): Promise<SourceRecoveryReplies[Action]>;
	platformFacts(entry: Record<string, unknown>, retirements: SourceRetirement[], protectedIndexes: number[]): PlatformFacts;
	parseLuaJson(raw: string, action: string): Record<string, unknown>;
}

export function parseLuaJson(raw: string, action: string): Record<string, unknown> {
	try { return JSON.parse(raw); }
	catch (error) { throw new Error(`${action} returned invalid JSON: ${raw.slice(0, 500)}`, { cause: error }); }
}

export async function sourceRecoveryCall<Action extends keyof SourceRecoveryReplies>(
	host: Pick<InstanceRecoveryHost, "lua" | "parseLuaJson">,
	action: Action,
	...args: Array<string | number | boolean | null>
): Promise<SourceRecoveryReplies[Action]> {
	const response = host.parseLuaJson(await host.lua.sourceRecovery(action, ...args), `Source recovery ${action}`);
	if (response?.success !== true) throw new Error(String(response?.error || "Source recovery refused"));
	return response as SourceRecoveryReplies[Action];
}

/**
 * Only the controller knows whether a ship of a restored save already moved to another server. Without it every ship
 * stays locked, and the whole check is repeated one try after the other. A refusal is not repeated: it needs a repair.
 */
export async function finishStartupCheck(host: InstanceRecoveryHost, epoch: string): Promise<void> {
	let logged: string | undefined;
	host.startupCheckFailures = 0;
	for (;;) {
		try { return await host.reconcileSourceRetirements(epoch); }
		catch (error) {
			host.assertRecoveryRuntime(epoch);
			const notReady = error instanceof UnavailableError;
			if (!notReady && !isSessionLostError(error) && !host.startupCheck?.interrupted) throw error;
			const reason = notReady ? getErrorMessage(error) : "the connection was lost";
			if (reason !== logged) {
				logged = reason;
				host.logger.warn(`The startup check waits for the controller and starts again by itself. All platforms it has not confirmed stay locked: ${reason}`);
			}
			if (host.startupCheck?.controllerBack) continue;
			host.recoveryStatus!.waitingForController = true;
			// The returning connection ends the pause. The timer is for a controller that is connected but not ready.
			await new Promise<void>(resolve => {
				const timer = setTimeout(resolve, retryPause(++host.startupCheckFailures));
				host.endStartupPause = () => { clearTimeout(timer); resolve(); };
			});
			host.endStartupPause = null;
			host.assertRecoveryRuntime(epoch);
		}
	}
}

export async function reconcileSourceRetirements(host: InstanceRecoveryHost, epoch: string): Promise<void> {
	host.recoveryStatus = { epoch, state: "reconciling", notices: [] };
	if (host.retirementLoadError) throw new Error(host.retirementLoadError);
	const check = host.startupCheck = { interrupted: false, controllerBack: false };
	const assertCurrent = () => {
		host.assertRecoveryRuntime(epoch);
		if (check.interrupted) throw new Error("The connection to the controller changed during the startup check");
	};
	const inst = (host.i ?? host.instance)!;
	const policy = await inst.sendTo("controller", new messages.RecoveryPolicyRequest({ instanceId: inst.id, epoch, action: "begin" }));
	assertCurrent();
	const mode = recoveryMode(policy.mode);
	const journal = host.retirementJournal.snapshot();
	const call = async <Action extends "begin" | "reconcile" | "finish">(action: Action, ...args: Array<string | number | boolean | null>) => {
		assertCurrent();
		const response = await host.sourceRecoveryCall(action, ...args);
		assertCurrent();
		return response;
	};
	const begin = await call("begin", epoch, journal.id, journal.retirements.length > 0, mode, policy.allowAdoption === true);
	host.recoveryStatus.mode = mode;
	const roster = Object.values(begin.platforms ?? {});
	const protectedIndexes = policy.protectedSourceIndexes ?? (policy.allowAdoption ? [] : [-1]);
	const facts = roster.map(entry => host.platformFacts(entry, journal.retirements, protectedIndexes));
	if (protectedIndexes.includes(-1) && facts.some(platform => platform.lockKind === "startup" && !platform.journalUidMatch)) {
		throw new Error("An unresolved handoff has no source platform index; platforms remain protected");
	}
	const classified = await inst.sendTo("controller", new messages.LineageClassifyRequest({ instanceId: inst.id, epoch, platforms: facts }));
	assertCurrent();
	const verdicts = new Map<number, LineageVerdict>();
	for (const verdict of classified?.verdicts ?? []) verdicts.set(verdict.platformIndex, verdict);
	let quarantined = 0;
	for (const platform of facts) {
		const verdict = verdicts.get(platform.platformIndex);
		if (!verdict) throw new Error(`Controller returned no lineage verdict for platform ${platform.platformIndex}`);
		const retired = journal.retirements.find(record => record.platformUid === platform.platformUid);
		const response = await call("reconcile", platform.platformIndex, platform.platformUid, retired?.exportId ?? null,
			platform.protected, JSON.stringify(verdict));
		if (response.quarantined) quarantined++;
		if (response.notice) host.recoveryStatus.notices.push(response.notice);
	}
	await host.lua.uploads.initialize(epoch);
	assertCurrent();
	const applied = await host.lua.configurePlanetPolicy(configuredPlanets(host.cfg("surface_export.planets")), host.cfg<string>("instance.name"), epoch);
	assertCurrent();
	const finished = await call("finish");
	await inst.sendTo("controller", new messages.RecoveryPolicyRequest({ instanceId: inst.id, epoch, action: "finish", planets: applied }));
	host.assertRecoveryRuntime(epoch);
	host.appliedPlanets = applied;
	host.recoveryStatus.quarantined = Number.isSafeInteger(finished.quarantined) ? finished.quarantined! : quarantined;
	host.recoveryStatus.state = "ready";
	await host.handlePlatformStateChanged({ force_name: "player" });
	if (quarantined) host.logger.warn(`${quarantined} platform(s) restored from a save remain protected or quarantined; review the recovery notices.`);
}

export function platformFacts(entry: Record<string, unknown>, retirements: SourceRetirement[], protectedIndexes: number[]): PlatformFacts {
	const integer = (value: unknown) => Number.isSafeInteger(value) ? value as number : null;
	const text = (value: unknown) => typeof value === "string" && value !== "" ? value : null;
	const platformIndex = integer(entry.platformIndex);
	if (platformIndex === null || platformIndex < 1) throw new Error("Recovery roster contains an invalid platform index");
	const platformUid = text(entry.platformUid);
	const lineage = entry.lineage === undefined || entry.lineage === null ? null : entry.lineage;
	if (lineage !== null && (!isLineage(lineage) || !isGeneration(entry.generation))) {
		throw new Error(`Recovery roster reports an invalid lineage for platform ${platformIndex}`);
	}
	const hubUnitNumber = integer(entry.hubUnitNumber);
	const surfaceIndex = integer(entry.surfaceIndex);
	return {
		platformIndex, platformUid, hadIdentity: entry.hadIdentity === true,
		lineage, generation: lineage === null ? null : entry.generation as number,
		hubUnitNumber, surfaceIndex, platformName: text(entry.platformName), forceName: text(entry.forceName),
		lockKind: text(entry.lockKind), jobOwns: entry.jobOwns === true,
		journalUidMatch: platformUid !== null && retirements.some(record => record.platformUid === platformUid),
		journalHubMatch: journalHubMatch(retirements, surfaceIndex, hubUnitNumber),
		protected: protectedIndexes.includes(platformIndex),
	};
}

export async function handleLineageCandidatesRequest(
	host: InstanceRecoveryHost,
	request: messages.LineageCandidatesRequest,
): Promise<ReturnType<typeof messages.LineageCandidatesRequest.Response.fromJSON>> {
	if (host.recoveryStatus?.state !== "ready") throw new Error("Source recovery is not ready");
	const epoch = host.timingEpoch;
	const response = host.parseLuaJson(await host.lua.resolutionCandidates(), "Resolution candidates");
	host.assertRecoveryRuntime(epoch);
	if (response.success !== true) throw new Error(String(response.error || "Resolution candidates refused"));
	const retirements = host.retirementJournal.snapshot().retirements;
	const listed = Array.isArray(response.platforms) ? response.platforms : Object.values(response.platforms || {});
	const text = (value: unknown) => typeof value === "string" && value !== "" ? value : null;
	const integer = (value: unknown) => Number.isSafeInteger(value) ? value as number : null;
	const platforms = (listed as Array<Record<string, unknown>>).map(entry => ({
		...host.platformFacts(entry, retirements, request.protectedSourceIndexes),
		retiredExportId: retirements.find(record => record.platformUid === text(entry.platformUid))?.exportId ?? text(entry.retiredExportId),
		state: (entry.state === "tombstone" || entry.state === "resolving" ? entry.state : "quarantine") as "quarantine" | "tombstone" | "resolving",
		reason: text(entry.reason), ownerJobId: text(entry.ownerJobId),
		holderInstanceId: integer(entry.holderInstanceId), holderGeneration: integer(entry.holderGeneration),
		resolutionRequestId: text(entry.resolutionRequestId),
		passengers: integer(entry.passengers), localCopy: entry.localCopy === true,
	}));
	return { success: true, epoch, platforms };
}

export async function handleApplyLineageResolutionRequest(
	host: InstanceRecoveryHost,
	request: messages.ApplyLineageResolutionRequest,
): Promise<ReturnType<typeof messages.ApplyLineageResolutionRequest.Response.fromJSON>> {
	if (host.recoveryStatus?.state !== "ready") throw new Error("Source recovery is not ready");
	const epoch = host.timingEpoch;
	const response = host.parseLuaJson(await host.lua.resolutionApply({ requestId: request.requestId, step: request.step,
		platformIndex: request.platformIndex, platformUid: request.platformUid, token: request.token, lineage: request.lineage,
		generation: request.generation, exportId: request.exportId, refreshIdentity: request.refreshIdentity }), "Resolution step");
	host.assertRecoveryRuntime(epoch);
	const reply: ReturnType<typeof messages.ApplyLineageResolutionRequest.Response.fromJSON> = { success: response.success === true };
	if (typeof response.error === "string") reply.error = response.error;
	if (typeof response.jobId === "string") reply.jobId = response.jobId;
	if (isLineage(response.lineage)) reply.lineage = response.lineage;
	if (isGeneration(response.generation)) reply.generation = response.generation;
	if (typeof response.platformUid === "string") reply.platformUid = response.platformUid;
	if (response.committed === true) reply.committed = true;
	if (reply.success) void host.handlePlatformStateChanged({ force_name: "player" });
	return reply;
}

export async function handleLineagePresenceRequest(
	host: InstanceRecoveryHost,
	request: messages.LineagePresenceRequest,
): Promise<ReturnType<typeof messages.LineagePresenceRequest.Response.fromJSON>> {
	if (host.recoveryStatus?.state !== "ready") throw new Error("Source recovery is not ready");
	const epoch = host.timingEpoch;
	const response = await host.sourceRecoveryCall("presence", JSON.stringify(request.lineages));
	host.assertRecoveryRuntime(epoch);
	return { success: true, epoch, lineages: Object.values(response.lineages ?? {}) };
}
