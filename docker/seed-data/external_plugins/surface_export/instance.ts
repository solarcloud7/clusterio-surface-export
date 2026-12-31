import fs from "fs";
import { readSettings } from "./shared/running-settings.js";
import { readEntityEvidence } from "./lib/history/entity-evidence.js";
import { randomUUID } from "node:crypto";
import { parseLuaTiming, TIMING_MARKER, TimingClock, timingContext, timed, timedSync } from "./lib/history/timing.js";
import { UnavailableError, type Logger, type ParsedFactorioOutput } from "@clusterio/lib";
import type { Instance, InstancePluginContext } from "@clusterio/host";
import { delay } from "./lib/game/delay.js";
import type { ExportData, ExportResult, ImportResult } from "./messages.js";
import { UploadUncertain } from "./lib/game/upload-session.js";
import * as messages from "./messages.js";
import { getErrorMessage, coercePlatformIndex, isBenignUnlockError, isSessionLostError, makeCanonicalTransferId, parseCanonicalTransferId, PLUGIN_NAME } from "./helpers.js";
import { readImportReport } from "./lib/transfers/import-report.js";
import { readArrivalWarnings } from "./lib/history/arrival-warnings.js";
import { FailureLog } from "./lib/common/failure-log.js";
import { LuaInterface } from "./lib/game/lua-interface.js";
import { parseSourceTransferLockStateJson } from "./lib/transfers/source-lock-state.js";
import { SourceRetirementJournal, journalHubMatch, type SourceRetirement } from "./lib/transfers/source-retirement-journal.js";
import type { LineageVerdict, PlatformFacts } from "./lib/lineage/lineage-classifier.js";
import { isGeneration, isLineage } from "./lib/lineage/lineage-registry.js";
import { recoveryMode, type InstanceRecoveryStatus, type RecoveryNotice } from "./shared/recovery.js";
import { configuredPlanets } from "./shared/planets.js";
import { importBlueprint } from "./shared/blueprint-import.js";
import { isDestinationGateFailureCode } from "./shared/destination-gate.js";

export const PLANET_REPORT_RETRY_MS = 10_000;
export const PLANET_REPORT_MAX_RETRY_MS = 300_000;
const retryPause = (failures: number) => Math.min(PLANET_REPORT_RETRY_MS * 2 ** (failures - 1), PLANET_REPORT_MAX_RETRY_MS);

type PermissiveLink = {
	handle(messageClass: unknown, handler: (...args: never[]) => unknown): void;
	sendTo(dst: "controller", message: unknown): Promise<messages.SimpleResponse & { transferId?: string; safeToUnlockSource?: boolean }>;
};

type LineagePresence = NonNullable<ReturnType<typeof messages.LineagePresenceRequest.Response.fromJSON>["lineages"]>[number];
type LuaList<T> = T[] | Record<string, T>; // an empty list of the game arrives as {}

/** What the game answers when it accepts a step of the startup check. */
interface SourceRecoveryReplies {
	begin: { platforms?: LuaList<Record<string, unknown>> };
	reconcile: { quarantined?: boolean; notice?: RecoveryNotice };
	finish: { quarantined?: number };
	identity: { missing: true } | { missing?: undefined; platformUid: string; surfaceIndex: number; lineage?: string; generation?: number; hubUnitNumber?: number };
	presence: { lineages?: LuaList<LineagePresence> };
}

export class InstancePlugin {
	private static readonly instances = new WeakMap<Instance, InstancePlugin>();

	private constructor(readonly instance: Instance, readonly logger: Logger) {}

	static async fromContext(context: InstancePluginContext): Promise<InstancePlugin> {
		const { instance, logger, plugin: info } = context;
		const plugin = new InstancePlugin(instance, logger);
		await plugin.init();
		instance.hooks.start.attach(info.name, () => plugin.onStart());
		instance.hooks.stop.attach(info.name, () => plugin.onStop());
		instance.hooks.exit.attach(info.name, () => plugin.onExit());
		instance.hooks.controllerConnectionEvent.attach(info.name, event => plugin.onControllerConnectionEvent(event));
		instance.hooks.output.attach(info.name, (parsed, line) => plugin.onOutput(parsed, line));
		InstancePlugin.instances.set(instance, plugin);
		return plugin;
	}

	static get(instance: Instance): InstancePlugin | undefined {
		return InstancePlugin.instances.get(instance);
	}

	private get i(): Instance { return this.instance; }
	private get link(): PermissiveLink { return this.instance as unknown as PermissiveLink; }
	private cfg<T = unknown>(key: string): T {
		return (this.instance.config as { get(k: string): unknown }).get(key) as T;
	}
	private lua!: LuaInterface;
	private retirementJournal!: SourceRetirementJournal;
	private retirementLoadError?: string;
	private timingEpoch = randomUUID();
	private recoveryStatus?: InstanceRecoveryStatus;
	/** The running or last startup check. An event of the controller's connection ends its right to go on. */
	private startupCheck?: { interrupted: boolean; controllerBack: boolean };
	private startupCheckFailures = 0;
	private endStartupPause: (() => void) | null = null;
	private appliedPlanets: string[] | null = null;
	private planetReportTimer: ReturnType<typeof setTimeout> | null = null;
	private planetReportFailures = 0;
	private planetReportProblem?: string;
	private planetReportGeneration = 0;
	private blueprintImportRunning = false;
	private inFlightImports = new Map<string, number>();
	private async withTiming<T>(jobId: string, exportId: string | undefined, stage: string, fn: () => Promise<T>): Promise<T> {
		const clock = new TimingClock(jobId, "instance", record => {
			record.instanceId = this.i.id;
			record.exportId = record.exportId ?? exportId;
			void Promise.resolve().then(() => this.i.sendTo("controller", new messages.OperationTimingEvent(record)))
				.catch(error => this.logger.warn(`Instance profiling delivery failed: ${getErrorMessage(error)}`));
		});
		return timingContext.run(clock, () => clock.measure(stage, "inclusive", fn));
	}

	async onOutput(_parsed: ParsedFactorioOutput, line: string) {
		if (!line.includes(TIMING_MARKER)) return;
		const record = parseLuaTiming(line, this.i.id, this.timingEpoch);
		if (!record) { this.logger.warn("Invalid profiling record from Factorio"); return; }
		if (record.owner === "recovery-lua" && !record.operationId && record.exportId) {
			record.operationId = makeCanonicalTransferId(this.i.id, record.exportId);
		}
		try { await this.i.sendTo("controller", new messages.OperationTimingEvent(record)); }
		catch (error) { this.logger.warn(`Profiling delivery failed: ${getErrorMessage(error)}`); }
	}


	normalizeRconScalarResult(value: unknown) {
		const text = String(value ?? "");
		const lines = text
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(Boolean);
		return lines.length ? lines[lines.length - 1] : "";
	}

	isInvalidExportId(exportId: string | null | undefined) {
		if (!exportId) {
			return true;
		}
		const lowered = String(exportId).trim().toLowerCase();
		return lowered.startsWith("export_failed")
			|| lowered === "nil"
			|| lowered.startsWith("error");
	}

	async init() {
		this.logger.info("Surface Export plugin initializing...");
		this.logger.info(`Instance ID: ${this.i.id}, Name: ${this.i.config.get("instance.name")}`);
		this.validateInstanceConfiguration();
		this.lua = new LuaInterface({ sendRcon: (command, expectEmpty) => this.i.sendRcon(command, expectEmpty, PLUGIN_NAME) }, this.logger);
		this.retirementJournal = new SourceRetirementJournal(this.i.path("surface_export_source_retirements.json"));
		try { await this.retirementJournal.load(); }
		catch (error) {
			this.retirementLoadError = getErrorMessage(error);
			this.logger.error(`Source recovery journal unavailable: ${this.retirementLoadError}`);
		}

		this.i.server.handle("surface_export_complete", this.handleExportComplete.bind(this));

		this.i.server.handle("surface_import_file_request", this.handleImportFileRequest.bind(this));

		this.i.server.handle("surface_export_import_complete", this.handleImportCompleteValidation.bind(this));

		this.i.server.handle("surface_platform_state_changed", this.handlePlatformStateChanged.bind(this));

		this.i.server.handle("surface_teleport_roster_request", this.handleTeleportRosterRequest.bind(this));

		this.i.server.handle("surface_route_alert", this.handleRouteAlert.bind(this));

		this.i.server.handle("surface_export_arrival_warnings", this.handleArrivalWarnings.bind(this));

		this.i.handle(messages.ExportPlatformRequest, this.handleExportPlatformRequest.bind(this));
		this.i.handle(messages.ReadEntityEvidenceRequest, request => readEntityEvidence(this.instance.path("script-output"), request));
		this.i.handle(messages.ImportPlatformRequest, this.handleImportPlatformRequest.bind(this));
		this.i.handle(messages.ImportBlueprintPlatformRequest, this.handleImportBlueprintPlatformRequest.bind(this));
		this.i.handle(messages.JobsStatusRequest, async request => {
			const inFlight = (this.inFlightImports ??= new Map<string, number>());
			const inFlightBefore = new Set(inFlight.keys());
			const batch = await this.lua.jobStatus(request.jobs);
			for (const job of batch.jobs) {
				if (job.state === "unavailable" && !job.phase && job.operationId
					&& (inFlightBefore.has(job.operationId) || inFlight.has(job.operationId))) {
					job.phase = "upload receiving";
				}
			}
			return batch;
		});
		this.i.handle(messages.AnnouncePlayerTravelRequest, request => this.lua.announcePlayerTravel(request));
		this.i.handle(messages.RelayRouteAlertRequest, request => this.lua.relayRouteAlert(request));
		this.i.handle(messages.ReadExportRequest, this.handleReadExportRequest.bind(this));
		this.i.handle(messages.DeleteSourcePlatformRequest, this.handleDeleteSourcePlatform.bind(this));
		this.i.handle(messages.DestinationTransferGateRequest, this.handleDestinationTransferGate.bind(this));
		this.i.handle(messages.UnlockSourcePlatformRequest as never, this.handleUnlockSourcePlatform.bind(this) as never);
		this.i.handle(messages.GetSourceTransferLockStateRequest, this.handleGetSourceTransferLockState.bind(this));
		this.link.handle(messages.TransferStatusUpdate, this.handleTransferStatusUpdate.bind(this));
		this.link.handle(messages.InstanceListPlatformsRequest, this.handleInstanceListPlatformsRequest.bind(this));
		this.i.handle(messages.ReadRunningSettingsRequest, this.readRunningSettings.bind(this));
		this.i.handle(messages.SpaceLocationsRequest, this.handleSpaceLocationsRequest.bind(this));
		this.link.handle(messages.PushGatewayConfigRequest, this.handlePushGatewayConfig.bind(this));
		this.i.handle(messages.LineagePresenceRequest, this.handleLineagePresenceRequest.bind(this));
		this.i.handle(messages.LineageCandidatesRequest, this.handleLineageCandidatesRequest.bind(this));
		this.i.handle(messages.ApplyLineageResolutionRequest, this.handleApplyLineageResolutionRequest.bind(this));

		this.logger.info("Surface Export plugin initialized");
	}

	async onStart() {
		this.forgetAppliedPlanets();
		this.appliedDebugMode = undefined;
		this.appliedAutoPause = await this.readAppliedAutoPause();
		void this.warnIfFrozen();
		this.replaceRuntime();
		const epoch = this.timingEpoch;
		// Clusterio bounds onStart. Keep the variable-size roster off that hook;
		// Lua's startup gate remains closed until reconciliation acknowledges finish.
		void this.startRuntime(epoch).catch(error => {
			if (this.timingEpoch === epoch) {
				if (this.recoveryStatus) { this.recoveryStatus.state = "blocked"; this.recoveryStatus.error = getErrorMessage(error); }
				this.logger.error(`Source recovery startup refused; platforms remain protected. Repair the cause and restart the instance: ${getErrorMessage(error)}`);
			}
		});
	}

	/** Work that still waits for an answer belongs to the old runtime and must not go on. */
	private replaceRuntime() {
		this.timingEpoch = randomUUID();
		this.endStartupPause?.();
	}

	private assertRecoveryRuntime(epoch: string) {
		if (this.timingEpoch !== epoch) throw new Error("Source recovery runtime stopped or replaced");
	}

	private async startRuntime(epoch: string): Promise<void> {
		try { await this.i.sendTo("controller", new messages.OperationTimingEvent({ v: 1, id: "runtime_started", clockId: this.timingEpoch, jobId: "runtime", instanceId: this.i.id, owner: "instance", stage: "runtime_started", kind: "inclusive", status: "completed", revision: 1, startMs: null, endMs: null, executionMs: null })); }
		catch (error) { this.logger.warn(`Runtime profiling notification failed: ${getErrorMessage(error)}`); }
		this.assertRecoveryRuntime(epoch);
		await this.ensureLuaConsoleUnlocked();
		this.assertRecoveryRuntime(epoch);
		await this.finishStartupCheck(epoch);
		this.assertRecoveryRuntime(epoch);
		await this.sendConfigurationToLua();
		this.assertRecoveryRuntime(epoch);
		await this.sendGatewayConfigToLua();
		this.assertRecoveryRuntime(epoch);
		this.logger.info("Instance started - Surface Export recovery reconciled and plugin ready");
	}

	private async sourceRecoveryCall<Action extends keyof SourceRecoveryReplies>(action: Action, ...args: Array<string | number | boolean | null>): Promise<SourceRecoveryReplies[Action]> {
		const response = this.parseLuaJson(await this.lua.sourceRecovery(action, ...args), `Source recovery ${action}`);
		if (response?.success !== true) throw new Error(String(response?.error || "Source recovery refused"));
		return response as SourceRecoveryReplies[Action];
	}

	/**
	 * Only the controller knows whether a ship of a restored save already moved to another server. Without it every ship
	 * stays locked, and the whole check is repeated one try after the other. A refusal is not repeated: it needs a repair.
	 */
	private async finishStartupCheck(epoch: string): Promise<void> {
		let logged: string | undefined;
		this.startupCheckFailures = 0;
		for (;;) {
			try { return await this.reconcileSourceRetirements(epoch); }
			catch (error) {
				this.assertRecoveryRuntime(epoch);
				const notReady = error instanceof UnavailableError;
				if (!notReady && !isSessionLostError(error) && !this.startupCheck?.interrupted) throw error;
				const reason = notReady ? getErrorMessage(error) : "the connection was lost";
				if (reason !== logged) {
					logged = reason;
					this.logger.warn(`The startup check waits for the controller and starts again by itself. All platforms it has not confirmed stay locked: ${reason}`);
				}
				if (this.startupCheck?.controllerBack) continue;
				this.recoveryStatus!.waitingForController = true;
				// The returning connection ends the pause. The timer is for a controller that is connected but not ready.
				await new Promise<void>(resolve => {
					const timer = setTimeout(resolve, retryPause(++this.startupCheckFailures));
					this.endStartupPause = () => { clearTimeout(timer); resolve(); };
				});
				this.endStartupPause = null;
				this.assertRecoveryRuntime(epoch);
			}
		}
	}

	private async reconcileSourceRetirements(epoch: string): Promise<void> {
		this.recoveryStatus = { epoch, state: "reconciling", notices: [] };
		if (this.retirementLoadError) throw new Error(this.retirementLoadError);
		const check = this.startupCheck = { interrupted: false, controllerBack: false };
		const assertCurrent = () => {
			this.assertRecoveryRuntime(epoch);
			if (check.interrupted) throw new Error("The connection to the controller changed during the startup check");
		};
		const policy = await this.i.sendTo("controller", new messages.RecoveryPolicyRequest({ instanceId: this.i.id, epoch, action: "begin" }));
		assertCurrent();
		const mode = recoveryMode(policy.mode);
		const journal = this.retirementJournal.snapshot();
		const call = async <Action extends "begin" | "reconcile" | "finish">(action: Action, ...args: Array<string | number | boolean | null>) => {
			assertCurrent();
			const response = await this.sourceRecoveryCall(action, ...args);
			assertCurrent();
			return response;
		};
		const begin = await call("begin", epoch, journal.id, journal.retirements.length > 0, mode, policy.allowAdoption === true);
		this.recoveryStatus.mode = mode;
		const roster = Object.values(begin.platforms ?? {});
		const protectedIndexes = policy.protectedSourceIndexes ?? (policy.allowAdoption ? [] : [-1]);
		const facts = roster.map(entry => this.platformFacts(entry, journal.retirements, protectedIndexes));
		if (protectedIndexes.includes(-1) && facts.some(platform => platform.lockKind === "startup" && !platform.journalUidMatch)) {
			throw new Error("An unresolved handoff has no source platform index; platforms remain protected");
		}
		const classified = await this.i.sendTo("controller", new messages.LineageClassifyRequest({ instanceId: this.i.id, epoch, platforms: facts }));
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
			if (response.notice) this.recoveryStatus.notices.push(response.notice);
		}
		await this.lua.uploads.initialize(epoch);
		assertCurrent();
		const applied = await this.lua.configurePlanetPolicy(configuredPlanets(this.cfg("surface_export.planets")), this.cfg<string>("instance.name"), epoch);
		assertCurrent();
		const finished = await call("finish");
		await this.i.sendTo("controller", new messages.RecoveryPolicyRequest({ instanceId: this.i.id, epoch, action: "finish", planets: applied }));
		this.assertRecoveryRuntime(epoch);
		this.appliedPlanets = applied;
		this.recoveryStatus.quarantined = Number.isSafeInteger(finished.quarantined) ? finished.quarantined! : quarantined;
		this.recoveryStatus.state = "ready";
		await this.handlePlatformStateChanged({ force_name: "player" });
		if (quarantined) this.logger.warn(`${quarantined} platform(s) restored from a save remain protected or quarantined; review the recovery notices.`);
	}

	private platformFacts(entry: Record<string, unknown>, retirements: SourceRetirement[], protectedIndexes: number[]): PlatformFacts {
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

	private parseLuaJson(raw: string, action: string): Record<string, unknown> {
		try { return JSON.parse(raw); }
		catch (error) { throw new Error(`${action} returned invalid JSON: ${raw.slice(0, 500)}`, { cause: error }); }
	}

	async handleLineageCandidatesRequest(request: messages.LineageCandidatesRequest): Promise<ReturnType<typeof messages.LineageCandidatesRequest.Response.fromJSON>> {
		if (this.recoveryStatus?.state !== "ready") throw new Error("Source recovery is not ready");
		const epoch = this.timingEpoch;
		const response = this.parseLuaJson(await this.lua.resolutionCandidates(), "Resolution candidates");
		this.assertRecoveryRuntime(epoch);
		if (response.success !== true) throw new Error(String(response.error || "Resolution candidates refused"));
		const retirements = this.retirementJournal.snapshot().retirements;
		const listed = Array.isArray(response.platforms) ? response.platforms : Object.values(response.platforms || {});
		const text = (value: unknown) => typeof value === "string" && value !== "" ? value : null;
		const integer = (value: unknown) => Number.isSafeInteger(value) ? value as number : null;
		const platforms = (listed as Array<Record<string, unknown>>).map(entry => ({
			...this.platformFacts(entry, retirements, request.protectedSourceIndexes),
			retiredExportId: retirements.find(record => record.platformUid === text(entry.platformUid))?.exportId ?? text(entry.retiredExportId),
			state: (entry.state === "tombstone" || entry.state === "resolving" ? entry.state : "quarantine") as "quarantine" | "tombstone" | "resolving",
			reason: text(entry.reason), ownerJobId: text(entry.ownerJobId),
			holderInstanceId: integer(entry.holderInstanceId), holderGeneration: integer(entry.holderGeneration),
			resolutionRequestId: text(entry.resolutionRequestId),
			passengers: integer(entry.passengers), localCopy: entry.localCopy === true,
		}));
		return { success: true, epoch, platforms };
	}

	async handleApplyLineageResolutionRequest(request: messages.ApplyLineageResolutionRequest): Promise<ReturnType<typeof messages.ApplyLineageResolutionRequest.Response.fromJSON>> {
		if (this.recoveryStatus?.state !== "ready") throw new Error("Source recovery is not ready");
		const epoch = this.timingEpoch;
		const response = this.parseLuaJson(await this.lua.resolutionApply({ requestId: request.requestId, step: request.step,
			platformIndex: request.platformIndex, platformUid: request.platformUid, token: request.token, lineage: request.lineage,
			generation: request.generation, exportId: request.exportId, refreshIdentity: request.refreshIdentity }), "Resolution step");
		this.assertRecoveryRuntime(epoch);
		const reply: ReturnType<typeof messages.ApplyLineageResolutionRequest.Response.fromJSON> = { success: response.success === true };
		if (typeof response.error === "string") reply.error = response.error;
		if (typeof response.jobId === "string") reply.jobId = response.jobId;
		if (isLineage(response.lineage)) reply.lineage = response.lineage;
		if (isGeneration(response.generation)) reply.generation = response.generation;
		if (typeof response.platformUid === "string") reply.platformUid = response.platformUid;
		if (response.committed === true) reply.committed = true;
		if (reply.success) void this.handlePlatformStateChanged({ force_name: "player" });
		return reply;
	}

	async handleLineagePresenceRequest(request: messages.LineagePresenceRequest): Promise<ReturnType<typeof messages.LineagePresenceRequest.Response.fromJSON>> {
		if (this.recoveryStatus?.state !== "ready") throw new Error("Source recovery is not ready");
		const epoch = this.timingEpoch;
		const response = await this.sourceRecoveryCall("presence", JSON.stringify(request.lineages));
		this.assertRecoveryRuntime(epoch);
		return { success: true, epoch, lineages: Object.values(response.lineages ?? {}) };
	}

	private appliedDebugMode?: boolean;
	private appliedAutoPause: boolean | null = null;

	async readAppliedAutoPause(): Promise<boolean | null> {
		try {
			const settings = JSON.parse(await fs.promises.readFile(this.instance.server.writePath("server-settings.json"), "utf8"));
			return typeof settings?.auto_pause === "boolean" ? settings.auto_pause : null;
		} catch (err: unknown) {
			this.logger.warn(`Could not read the auto_pause setting this server started with: ${getErrorMessage(err)}`);
			return null;
		}
	}

	async readRunningSettings({ instanceId, scope }: messages.ReadRunningSettingsRequest) {
		const epoch = this.timingEpoch;
		if (instanceId !== this.i.id || this.recoveryStatus?.state !== "ready") throw new Error("Startup incomplete");
		const raw = await this.i.sendRcon(
			'/sc if remote.interfaces.surface_export and remote.interfaces.surface_export.read_settings then rcon.print(helpers.table_to_json(remote.call("surface_export","read_settings"))) end',
			false, PLUGIN_NAME);
		this.assertRecoveryRuntime(epoch);
		return readSettings(raw, instanceId, epoch, scope);
	}

	async readTickPaused(): Promise<{ paused: boolean; clusterPause: boolean } | null> {
		try {
			const raw = String(await this.i.sendRcon(
				`/sc rcon.print((game.tick_paused and "paused" or "running") .. (remote.interfaces["cluster_pause"] and " cluster_pause" or ""))`,
				false, PLUGIN_NAME) ?? "").trim();
			const match = /^(paused|running)( cluster_pause)?$/.exec(raw);
			if (match) return { paused: match[1] === "paused", clusterPause: match[2] !== undefined };
			this.logger.warn(`Could not read whether the game is paused: unexpected reply ${raw.slice(0, 200)}`);
		} catch (err: unknown) {
			this.logger.warn(`Could not read whether the game is paused: ${getErrorMessage(err)}`);
		}
		return null;
	}

	async warnIfFrozen(): Promise<boolean> {
		const state = await this.readTickPaused();
		if (!state?.paused || state.clusterPause) return false;
		this.logger.warn("This save loaded with its game paused (game.tick_paused) and the cluster_pause plugin is not loaded here, "
			+ "so nothing will resume it. Transfers, imports and exports to and from this instance are refused while it is paused. "
			+ "Resume it with /sc game.tick_paused = false, or load cluster_pause on this instance.");
		return true;
	}

	async sendConfigurationToLua() {
		try {
			const batchSize = this.cfg<number>("surface_export.batch_size");
			const showProgress = this.cfg<boolean>("surface_export.show_progress");
			const debugMode = this.cfg<boolean>("surface_export.debug_mode");

			await this.lua.configure({ batchSize, showProgress, debugMode,
				beltBatchSize: this.cfg<number>("surface_export.belt_batch_size"),
				beltCaptureBudget: this.cfg<number>("surface_export.belt_capture_budget"),
				beltTrace: this.cfg<boolean>("surface_export.belt_trace"),
				debugDestinationSnapshot: this.cfg<boolean>("surface_export.debug_destination_snapshot"),
				profileBatches: this.cfg<boolean>("surface_export.profile_batches") });
			this.appliedDebugMode = debugMode === true;
			this.logger.info(`Configuration sent to Lua: batch_size=${batchSize}, show_progress=${showProgress}, debug_mode=${debugMode}`);
		} catch (err: unknown) {
			this.logger.error("The game did not confirm the instance settings. It may still use the settings of its save, including debug mode. "
				+ `Repair the cause and restart the instance: ${getErrorMessage(err)}`);
		}
	}


	private async applyGatewaysToLua({ gateways, activeGatewayNames, passengerCarry }: messages.GatewayConfigPayload): Promise<{ gateways: number }> {
		const keyed: Record<string, { targets: messages.ResolvedGatewayTarget[]; unlinkedPlanets?: string[] }> = {};
		for (const g of gateways || []) {
			keyed[g.gatewayName] = g.unlinkedPlanets ? { targets: g.targets || [], unlinkedPlanets: g.unlinkedPlanets } : { targets: g.targets || [] };
		}
		const applied = await this.lua.configureGateways(
			JSON.stringify(keyed),
			activeGatewayNames ? JSON.stringify(activeGatewayNames) : undefined,
		);
		if (passengerCarry) {
			await this.lua.configurePassengerCarry(passengerCarry);
		}
		return applied;
	}

	async handleRouteAlert(data: { key?: string; platform_name?: string; force_name?: string; icon?: string; active?: boolean; reason?: unknown }): Promise<void> {
		if (!data || typeof data.key !== "string" || typeof data.platform_name !== "string" || typeof data.icon !== "string") {
			this.logger.warn(`Ignoring malformed route alert from Lua: ${JSON.stringify(data)}`);
			return;
		}
		try {
			await this.i.sendTo("controller", new messages.RouteAlertEvent({
				key: data.key, platformName: data.platform_name, forceName: data.force_name || "player",
				icon: data.icon, active: data.active === true, reason: data.reason,
			}));
		} catch (err: unknown) {
			this.logger.warn(`Route alert could not reach the controller: ${getErrorMessage(err)}`);
		}
	}

	private unsentWarnings?: Set<{ transferId: string; warnings: messages.ArrivalWarning[] }>;
	private sendingWarnings?: Promise<void>;
	private warningFailures?: FailureLog;

	/** The game says this once. Until the controller has it, the server keeps it. */
	async handleArrivalWarnings(data: { transfer_id?: unknown; warnings?: unknown }): Promise<void> {
		const warnings = readArrivalWarnings(data?.warnings);
		if (typeof data?.transfer_id !== "string" || !warnings.length) {
			this.logger.warn(`Ignoring malformed arrival warnings from Lua: ${JSON.stringify(data)}`);
			return;
		}
		(this.unsentWarnings ??= new Set()).add({ transferId: data.transfer_id, warnings });
		await this.sendArrivalWarnings();
	}

	/** One round after the other: a report that arrives during a round, or a connection that returns, starts the next. */
	private sendArrivalWarnings(): Promise<void> {
		const failures = this.warningFailures ??= new FailureLog();
		return this.sendingWarnings = (this.sendingWarnings ?? Promise.resolve()).then(async () => {
			for (const report of [...this.unsentWarnings ?? []]) {
				try {
					const answer = await this.i.sendTo("controller", new messages.ArrivalWarningsRequest(report));
					if (!answer.success) throw new Error(answer.error || "the controller gave no reason");
					this.unsentWarnings?.delete(report);
					failures.worked("warnings");
				} catch (err: unknown) {
					if (failures.isNew("warnings", err)) this.logger.warn("What transfer "
						+ `${report.transferId} could not put back is not in the history yet; it is sent again when the controller returns: ${getErrorMessage(err)}`);
				}
			}
		});
	}

	async handleTeleportRosterRequest(): Promise<void> {
		try {
			const resp = (await this.link.sendTo(
				"controller",
				new messages.GetInstanceRosterRequest({ instanceId: this.i.id }),
			)) as unknown as { instances?: messages.RosterInstance[] };
			const instances = resp?.instances || [];
			await this.lua.pushTeleportRoster(JSON.stringify({ instances }));
			this.logger.info(`Teleport roster pushed to Lua: ${instances.length} instance(s)`);
		} catch (err: unknown) {
			this.logger.error(`Teleport roster request failed: ${getErrorMessage(err)}`);
		}
	}

	private async pullGatewayConfig() {
		const resp = (await this.link.sendTo(
			"controller",
			new messages.GetGatewayConfigRequest({ instanceId: this.i.id, planets: this.appliedPlanets ?? undefined }),
		)) as unknown as Partial<messages.GatewayConfigPayload> | undefined;
		const applied = await this.applyGatewaysToLua({ ...resp, gateways: resp?.gateways || [] });
		this.logger.info(`Gateway config pulled from controller: ${applied.gateways} gateway(s) applied`);
	}

	async sendGatewayConfigToLua() {
		try {
			await this.pullGatewayConfig();
			return;
		} catch (err: unknown) {
			this.logger.warn(`Gateway config pull failed, retrying in 10s: ${getErrorMessage(err)}`);
		}
		void (async () => {
			await delay(10_000);
			try {
				await this.pullGatewayConfig();
			} catch (err: unknown) {
				this.logger.error(
					`Gateway config pull FAILED after retry — this instance is running NO gateway config: `
					+ getErrorMessage(err));
			}
		})();
	}

	async handlePushGatewayConfig(request: messages.GatewayConfigPayload) {
		try {
			const applied = await this.applyGatewaysToLua({ ...request, gateways: request.gateways || [] });
			this.logger.info(`Gateway config applied: ${applied.gateways} gateway(s)`);
			return { success: true };
		} catch (err: unknown) {
			return { success: false, error: getErrorMessage(err) };
		}
	}

	onControllerConnectionEvent(event: string) {
		// After a drop the controller may be gone, and after a connect it may be another one that never saw this check.
		const controllerBack = event === "connect" || event === "resume";
		if (this.startupCheck) Object.assign(this.startupCheck, { interrupted: true, controllerBack });
		if (controllerBack) {
			this.startupCheckFailures = 0;
			this.endStartupPause?.();
			if (this.unsentWarnings?.size) void this.sendArrivalWarnings();
		}
		if (event !== "connect" || !this.appliedPlanets) return;
		this.planetReportFailures = 0;
		this.reportAppliedPlanets();
	}

	private reportAppliedPlanets() {
		this.cancelPlanetReport();
		const generation = this.planetReportGeneration;
		void this.pullGatewayConfig().then(() => {
			if (generation !== this.planetReportGeneration) return;
			this.planetReportFailures = 0;
			this.planetReportProblem = undefined;
		}, (err: unknown) => {
			if (generation !== this.planetReportGeneration || !this.appliedPlanets) return;
			this.planetReportFailures += 1;
			const problem = getErrorMessage(err);
			if (problem !== this.planetReportProblem) {
				this.planetReportProblem = problem;
				this.logger.warn(`Reporting this server's planets to the controller failed; the controller may not have this server's planets, and other servers then see none here. It is repeated until it works: ${problem}`);
			}
			this.planetReportTimer = setTimeout(() => {
				this.planetReportTimer = null;
				if (generation === this.planetReportGeneration && this.appliedPlanets) this.reportAppliedPlanets();
			}, retryPause(this.planetReportFailures));
		});
	}

	private cancelPlanetReport() {
		this.planetReportGeneration += 1;
		if (this.planetReportTimer) clearTimeout(this.planetReportTimer);
		this.planetReportTimer = null;
	}

	private forgetAppliedPlanets() {
		this.appliedPlanets = null;
		this.planetReportFailures = 0;
		this.cancelPlanetReport();
	}

	async onStop() {
		this.forgetAppliedPlanets();
		this.lua.uploads.stop();
		this.replaceRuntime();
		this.logger.info("Instance stopped - Surface Export plugin shutting down");
	}

	onExit() {
		this.forgetAppliedPlanets();
		this.lua.uploads.stop();
		// Clusterio also calls this on abrupt exit, without a preceding onStop.
		this.replaceRuntime();
	}

	async handleExportComplete(data: Record<string, unknown>) {
		return this.withTiming(String(data.export_id || "export-completion"), String(data.export_id || ""), "handleExportComplete", () => this.handleExportCompleteMeasured(data));
	}

	async handleExportCompleteMeasured(data: Record<string, unknown>) {
		const exportId = String(data.export_id || "").trim();
		this.logger.info(`Export complete send_json event received: export_id=${exportId}, platform=${data.platform_name}`);
		this.logger.verbose(`  destination_instance_id=${data.destination_instance_id} (type=${typeof data.destination_instance_id})`);
		this.logger.verbose(`  this.i.id=${this.i.id} (type=${typeof this.i.id})`);
		this.logger.info(`Platform export completed: ${exportId} (${data.platform_name})`);

		if (this.isInvalidExportId(exportId)) {
			this.logger.error(`Export completion send_json payload contained invalid export ID: ${JSON.stringify(data.export_id)}`);
			return;
		}

		let sending = false;
		try {
			const exportData = await this.getExportData(exportId);
			if (!exportData) throw new Error("the export is no longer in the game");

			sending = true;
			const sourcePlatformIndex = Number(data.platform_index);
			await this.i.sendTo("controller", new messages.PlatformExportEvent({
				exportId,
				platformName: String(data.platform_name || ""),
				platformIndex: Number.isInteger(sourcePlatformIndex) ? sourcePlatformIndex : null,
				instanceId: this.i.id,
				exportData: exportData,
				timestamp: Date.now(),
				exportMetrics: data.export_metrics || null,
			}));
			this.logger.info(`Sent platform export ${exportId} to controller`);

			if (data.destination_instance_id) {
				if (data.operation_id) {
					this.logger.info(`Skipping instance auto-transfer for controller-managed export ${exportId}`);
					return;
				}
				this.logger.info(`Auto-transfer requested: dest_instance_id=${data.destination_instance_id} (type=${typeof data.destination_instance_id})`);
				await this.startControllerTransfer(exportId, Number(data.destination_instance_id), Number(data.platform_index), String(data.platform_name || "unknown"));
			}
		} catch (err: unknown) {
			const reason = getErrorMessage(err);
			this.logger.error(`Error handling export completion for ${exportId}: ${reason}`);
			if (!data.destination_instance_id || data.operation_id) return;
			// A failed send may still have reached the controller, so only a failed read may suggest an unlock.
			await this.printTransferFailure(sending
				? `The result of the transfer of platform '${data.platform_name}' is unknown: ${reason}. Keep the platform locked until an administrator has established its ownership through recovery (docs/admins/recovery.md).`
				: `The transfer of platform '${data.platform_name}' stopped and nothing was sent: its export could not be read (${reason}). The platform is still locked; an administrator can release it with /unlock-platform ${data.platform_index}`);
		}
	}

	private async startControllerTransfer(exportId: string, targetInstanceId: number, platformIndex: number, platformName: string) {
		const canonicalExportId = makeCanonicalTransferId(this.i.id, exportId);
		this.logger.info(`  Sending TransferPlatformRequest to controller: exportId=${canonicalExportId}, targetInstanceId=${targetInstanceId}`);

		const transferResponse = await this.link.sendTo(
			"controller",
			new messages.TransferPlatformRequest({
				exportId: canonicalExportId,
				targetInstanceId,
				sourceInstanceId: this.i.id,
				sourceExportId: exportId,
			}),
		);

		if (transferResponse.success) {
			this.logger.info(`Transfer initiated: ${transferResponse.transferId}`);
			return;
		}
		this.logger.error(`Transfer failed: ${transferResponse.error}`);

		let released = false;
		if (transferResponse.safeToUnlockSource === true) {
			if (Number.isInteger(platformIndex)) {
				const unlockResult = String(await this.lua.unlockPlatform(platformIndex, undefined, exportId)).trim();
				released = unlockResult.startsWith("SUCCESS") || isBenignUnlockError(unlockResult);
				if (unlockResult.startsWith("SUCCESS")) {
					this.logger.info(`Source platform ${platformIndex} unlocked after refused transfer`);
				} else if (released) {
					this.logger.info(`Source platform ${platformIndex} was already unlocked (${unlockResult})`);
				} else {
					this.logger.error(`Unlock after refused transfer did NOT succeed (${unlockResult}); `
						+ "the source stays locked until an administrator releases it");
				}
			} else {
				this.logger.warn("Cannot unlock after failed transfer — no valid platform_index available");
			}
		} else {
			// The controller may have cancelled the transfer and released the platform itself. Only the game knows.
			released = (await this.handleGetSourceTransferLockState({ transferId: exportId, platformIndex, platformName })).state === "unlocked";
		}

		const refusal = transferResponse.error || "the controller gave no reason";
		await this.reportRouteTransferFailure(exportId, refusal);
		await this.printTransferFailure(released ? `Platform '${platformName}' aborted transfer: ${refusal}`
			: `The transfer of platform '${platformName}' stopped: ${refusal.replace(/[.\s]+$/, "")}. The platform stays locked. `
				+ "An administrator has to find out where it is before it can fly again (docs/admins/recovery.md).");
	}

	private async printTransferFailure(message: string) {
		try {
			await this.lua.printToGame(message, "{1, 0.3, 0.3}");
		} catch (err: unknown) {
			this.logger.warn(`Could not print the transfer failure in game: ${getErrorMessage(err)}`);
		}
	}

	private async reportRouteTransferFailure(jobId: string, failure: string) {
		try {
			const result = await this.lua.routeTransferFailed(jobId, failure);
			if (result?.success === false) this.logger.warn(`The planet route refused the failure of transfer ${jobId}: ${result.error ?? "no reason"}`);
		} catch (err: unknown) {
			this.logger.warn(`Could not hand the failure of transfer ${jobId} to the planet route: ${getErrorMessage(err)}`);
		}
	}

	async handlePlatformStateChanged(data: Record<string, unknown>) {
		const origin = data.surface_index !== undefined
			? `surface ${String(data.surface_index)} deleted`
			: `platform '${String(data.platform_name || "")}'`;
		try {
			await this.i.sendTo("controller", new messages.PlatformStateChangedEvent({
				instanceId: this.i.id,
				platformName: String(data.platform_name || ""),
				forceName: String(data.force_name || "player"),
			}));
			this.logger.info(`Tree rebroadcast requested: ${origin}`);
		} catch (err: unknown) {
			this.logger.warn(`Platform state change notification failed (${origin}): ${getErrorMessage(err)}`);
		}
	}

	async handleImportFileRequest(data: Record<string, unknown>) {
		this.logger.info(`Received import file request: ${data.filename}`);
		const filename = String(data.filename || "");
		const player = typeof data.requested_by === "number" ? data.requested_by : null; // none for the server console

		try {
			const result = await this.importPlatformFromFile(
				filename,
				typeof data.platform_name === "string" ? data.platform_name : null,
				typeof data.force_name === "string" ? data.force_name : "player",
				player,
			);

			// Once the game has accepted an import, it tells the player itself how it ended.
			if (result.success || player === null) return;
			await this.lua.printToPlayer(player, result.admissionUncertain
				? `It is unknown whether the import of '${filename}' started. If it did, you will still be told here how it ended. `
					+ "Look for the platform before you try again. The server log gives the reason."
				: `The import of '${filename}' failed: ${result.error}`);
		} catch (err: unknown) {
			this.logger.error(`Error handling import file request: ${getErrorMessage(err)}`);
		}
	}

	async exportPlatform(platformIndex: number, forceName = "player", targetInstanceId: number | null = null, operationId?: string, platformUid?: string): Promise<ExportResult> {
		const resolvedTargetId = Number(targetInstanceId);
		const hasTargetInstance = Number.isInteger(resolvedTargetId) && resolvedTargetId > 0;
		const targetArg = hasTargetInstance ? String(resolvedTargetId) : "nil";
		this.logger.info(`Exporting platform index ${platformIndex} for force "${forceName}" (targetInstanceId=${targetArg})`);

		try {
			const rconResult = await this.lua.exportPlatform(platformIndex, forceName, targetArg, operationId, platformUid);
			this.logger.info(`Export RCON result: ${rconResult}`);
			const exportResult = this.normalizeRconScalarResult(rconResult);
			const clock = timingContext.getStore();
			if (clock) { clock.exportId = exportResult; clock.bind(clock.jobId); }
			if (!exportResult || exportResult.toLowerCase() === "nil") {
				return { success: false, admissionUncertain: true, error: "Export admission unconfirmed - no export_id returned" };
			}
			// The reason can name a platform whose name has a line break, so the last line alone does not show the refusal.
			const failed = /^EXPORT_FAILED(?::([\s\S]*))?/im.exec(String(rconResult ?? ""));
			if (failed) {
				const reason = (failed[1] ?? "").trim().replace(/\s*[\r\n]+\s*/g, " ");
				if (hasTargetInstance && reason) return { success: false, error: reason };
				return { success: false, error: reason ? `Export failed - ${reason}` : "Export failed" };
			}

			const exportId = exportResult.trim();
			if (this.isInvalidExportId(exportId)) {
				return { success: false, admissionUncertain: true, error: "Export admission unconfirmed - invalid export_id returned" };
			}
			this.logger.info(`Export queued: ${exportId}`);

			return { success: true, exportId };
		} catch (err: unknown) {
			const errMsg = getErrorMessage(err);
			this.logger.error(`Export failed: ${errMsg}`);
			return { success: false, admissionUncertain: true, error: errMsg };
		}
	}

	async handleReadExportRequest(request: messages.ReadExportRequest): Promise<ReturnType<typeof messages.ReadExportRequest.Response.fromJSON>> {
		this.assertRecoveryRuntime(request.epoch);
		if (this.recoveryStatus?.state !== "ready") throw new Error("Source runtime is not ready");
		const exportData = await this.withTiming(request.exportId, request.exportId, "Retained export retrieval",
			() => this.getExportData(request.exportId));
		this.assertRecoveryRuntime(request.epoch);
		return exportData ? {success: true, exportId: request.exportId, epoch: request.epoch, exportData}
			: {success: false, error: "Completed export payload is no longer available in the source cache"};
	}

	async getExportData(exportId: string): Promise<ExportData | null> {
		const safeExportId = String(exportId || "").trim();
		if (this.isInvalidExportId(safeExportId)) throw new Error(`Invalid export ID: ${JSON.stringify(exportId)}`);
		const exportData = await this.lua.getExportJson(safeExportId);
		if (!exportData) return null;

		if (exportData.compressed && exportData.payload) {
			const compressedSize = ((exportData.payload as string).length / 1024).toFixed(1);
			this.logger.info(`Retrieved compressed export: ${compressedSize} KB (${exportData.compression})`);
		} else {
			const jsonSize = (JSON.stringify(exportData).length / 1024).toFixed(1);
			this.logger.info(`Retrieved uncompressed export: ${jsonSize} KB`);
		}

		return exportData as ExportData;
	}

	async listPlatforms(forceName = "player") {
		const parsed = await this.lua.listPlatformsJson(forceName || "player");
		return parsed.map((platform: Record<string, unknown>) => ({
			platformIndex: platform.platform_index,
			platformUid: platform.platform_uid ?? null,
			lineage: platform.lineage ?? null,
			lineageGeneration: platform.lineage_generation ?? null,
			lockKind: platform.lock_kind ?? null,
			platformName: platform.platform_name,
			forceName: platform.force_name || forceName || "player",
			surfaceIndex: platform.surface_index ?? null,
			surfaceName: platform.surface_name ?? null,
			entityCount: Number(platform.entity_count || 0),
			isLocked: Boolean(platform.is_locked),
			hasSpaceHub: Boolean(platform.has_space_hub),
			spaceLocation: platform.space_location ?? null,
			currentTarget: platform.current_target ?? null,
			speed: typeof platform.speed === "number" ? platform.speed : 0,
			state: platform.state ?? null,
			transferRefusal: platform.transfer_refusal ?? null,
		}));
	}

	async importPlatform(exportData: ExportData, forceName = "player"): Promise<ImportResult> {
		const platformName = exportData.platform_name || `Imported_${Date.now()}`;
		this.logger.info(`Importing platform "${platformName}" for force "${forceName}"`);

		try {
			const jsonData = timedSync("Payload serialization", () => JSON.stringify(exportData));
			const sizeKB = (jsonData.length / 1024).toFixed(1);

			if (exportData.compressed) {
				this.logger.info(`Import data size: ${sizeKB} KB (compressed with ${exportData.compression})`);
			} else {
				this.logger.info(`Import data size: ${sizeKB} KB (uncompressed)`);
			}

			const receipt = await timed("RCON payload upload", "round-trip", () => this.lua.importPlatformChunked(platformName, forceName, exportData));

			this.logger.info("All chunks sent, import queued for async processing");
			return { success: true, jobId: receipt.jobId, epoch: receipt.epoch, attemptId: receipt.attemptId };

		} catch (err: unknown) {
			if (err instanceof UploadUncertain) return {success: false, admissionUncertain: true,
				error: err.message, jobId: err.jobId, epoch: err.epoch, attemptId: err.attemptId};
			const errMsg = getErrorMessage(err);
			this.logger.error(`Import failed: ${errMsg}`);
			return { success: false, error: errMsg };
		}
	}

	/** The error is for the player. Its cause is for the log. */
	private async readImportFile(filename: string): Promise<ExportData> {
		const scriptOutputPath = this.instance.path("script-output", filename);
		this.logger.verbose(`Reading file from: ${scriptOutputPath}`);
		let fileContent: string;
		try {
			fileContent = await fs.promises.readFile(scriptOutputPath, "utf8");
		} catch (err: unknown) {
			throw new Error((err as NodeJS.ErrnoException).code === "ENOENT"
				? `There is no file '${filename}' in the script-output folder of this server.`
				: `The file '${filename}' could not be read. The server log gives the reason.`, { cause: err });
		}
		this.logger.info(`File loaded: ${(fileContent.length / 1024).toFixed(1)} KB`);
		try {
			const exportData: unknown = JSON.parse(fileContent);
			if (!exportData || typeof exportData !== "object" || Array.isArray(exportData)) throw new Error("It holds no JSON object");
			return exportData as ExportData;
		} catch (err: unknown) {
			throw new Error(`The file '${filename}' is not an exported platform.`, { cause: err });
		}
	}

	/** requestedBy: the number of the player in the game who is told how the import ended. */
	async importPlatformFromFile(filename: string, platformName: string | null = null, forceName = "player",
		requestedBy: number | null = null): Promise<ImportResult> {
		this.logger.info(`Importing platform from file "${filename}" for force "${forceName}"`);

		try {
			const exportData = await this.readImportFile(filename);
			const targetPlatformName = platformName || exportData.platform_name || `Imported_${Date.now()}`;

			exportData._operationId = `file-import:${randomUUID()}`;
			exportData._standaloneImport = true;
			delete exportData._transferId;
			delete exportData._sourceInstanceId;
			delete exportData._lineage;
			delete exportData._lineageGeneration;
			delete exportData._requestedBy;
			if (requestedBy !== null) exportData._requestedBy = requestedBy;
			const receipt = await this.lua.importPlatformChunked(targetPlatformName, forceName, exportData);

			this.logger.info("Platform import chunks sent successfully");

			return { success: true, jobId: receipt.jobId, epoch: receipt.epoch, attemptId: receipt.attemptId };

		} catch (err: unknown) {
			const errMsg = getErrorMessage(err);
			const cause = err instanceof Error && err.cause ? ` (${getErrorMessage(err.cause)})` : "";
			this.logger.error(`Import from file failed: ${errMsg}${cause}`);
			if (err instanceof UploadUncertain) return {success: false, admissionUncertain: true,
				error: err.message, jobId: err.jobId, epoch: err.epoch, attemptId: err.attemptId};
			return { success: false, error: errMsg };
		}
	}

	async ensureLuaConsoleUnlocked() {
		for (let attempt = 1; attempt <= 2; attempt += 1) {
			try {
				await this.lua.signalReady();
				if (attempt === 1) {
					continue;
				}
				this.logger.info("Lua console unlocked for Surface Export automation");
				return;
			} catch (err: unknown) {
				this.logger.warn(`RCON handshake attempt ${attempt} failed: ${getErrorMessage(err)}`);
			}
		}
		this.logger.warn("Unable to confirm Lua console unlock; subsequent exports may require a manual command rerun.");
	}

	async handleExportPlatformRequest(request: { operationId?: string; platformUid?: string; platformIndex: number; forceName?: string; targetInstanceId?: number | null }) {
		return this.withTiming(request.operationId || `export-request:${randomUUID()}`, undefined, "Export request handling", () =>
			this.exportPlatform(request.platformIndex, request.forceName, request.targetInstanceId ?? null, request.operationId, request.platformUid));
	}

	async handleImportBlueprintPlatformRequest(request: { blueprintString: string; platformName: string; targetPlanet: string }): Promise<ReturnType<typeof messages.ImportBlueprintPlatformRequest.Response.fromJSON>> {
		if (this.blueprintImportRunning) return { success: false, error: "Another blueprint import is running on this instance; retry when it has finished", failedStep: null, report: null };
		this.blueprintImportRunning = true;
		this.logger.info(`Blueprint import of "${request.platformName}" at ${request.targetPlanet} started`);
		try {
			const result = await importBlueprint({
				text: request.blueprintString,
				name: request.platformName,
				planet: request.targetPlanet,
				send: command => this.i.sendRcon(command, false, PLUGIN_NAME),
				log: line => this.logger.verbose(`Blueprint import: ${line}`),
			});
			if (result.success) this.logger.info(`Blueprint import of "${request.platformName}" finished: ${result.report.entitiesBuilt}/${result.report.entitiesExpected} entities, ${result.report.ghostsLeft} ghosts left`);
			else this.logger.error(`Blueprint import of "${request.platformName}" failed${result.failedStep ? ` at ${result.failedStep}` : ""}: ${result.error}`);
			return result;
		} finally {
			this.blueprintImportRunning = false;
		}
	}

	async handleImportPlatformRequest(request: { exportData: ExportData; forceName?: string; targetPlanet?: string | null }) {
		return this.withTiming(String(request.exportData?._operationId || request.exportData?._transferId || "unassociated-import"), undefined, "Import request handling", () => this.handleImportPlatformRequestMeasured(request));
	}

	async handleImportPlatformRequestMeasured(request: { exportData: ExportData; forceName?: string; targetPlanet?: string | null }) {
		const operationId = String(request.exportData?._operationId || request.exportData?._transferId || "");
		const hasTransferId = Boolean(request.exportData && request.exportData._transferId);
		const dataSize = request.exportData ? JSON.stringify(request.exportData).length : 0;
		this.logger.info(`ImportPlatformRequest received: force=${request.forceName}, isTransfer=${hasTransferId}, dataSize=${(dataSize / 1024).toFixed(1)}KB, targetPlanet=${request.targetPlanet ?? "default"}`);
		if (hasTransferId) {
			this.logger.info(`  transfer_id=${request.exportData._transferId}, source_instance=${request.exportData._sourceInstanceId}`);
		}
		if (request.targetPlanet) {
			(request.exportData as Record<string, unknown>)._targetPlanet = request.targetPlanet;
		}
		const inFlight = (this.inFlightImports ??= new Map<string, number>());
		if (operationId) inFlight.set(operationId, (inFlight.get(operationId) ?? 0) + 1);
		try {
			return await this.importPlatform(request.exportData, request.forceName || "player");
		} finally {
			if (operationId) {
				const remaining = (inFlight.get(operationId) ?? 1) - 1;
				if (remaining <= 0) inFlight.delete(operationId);
				else inFlight.set(operationId, remaining);
			}
		}
	}

	async handleInstanceListPlatformsRequest(request: { forceName?: string }) {
		const forceName = request.forceName || "player";
		let platforms: Awaited<ReturnType<InstancePlugin["listPlatforms"]>> = [];
		let platformError: string | null = null;
		try { platforms = await this.listPlatforms(forceName); }
		catch (err: unknown) {
			platformError = getErrorMessage(err);
			this.logger.error(`List platforms failed: ${platformError}`);
		}
		const tickPaused = await this.readTickPaused();
		return {
			debugMode: this.appliedDebugMode ?? null,
			autoPause: this.appliedAutoPause,
			tickPaused: tickPaused?.paused ?? null,
			instanceId: this.i.id,
			instanceName: this.i.config.get("instance.name"),
			forceName,
			platforms,
			platformError,
			recovery: this.recoveryStatus,
		};
	}

	async handleSpaceLocationsRequest() {
		return this.lua.spaceLocations();
	}

	async handleImportCompleteValidation(data: Record<string, unknown>) {
		return this.withTiming(String(data.operation_id || data.transfer_id || "import-completion"), undefined, "handleImportCompleteValidation", () => this.handleImportCompleteValidationMeasured(data));
	}

	async handleImportCompleteValidationMeasured(data: Record<string, unknown>) {
		this.logger.info(`Import completed for ${data.platform_name}, performing validation`);
		if (data.metrics) this.logger.info(`Import metrics: ${JSON.stringify(data.metrics)}`);

		const report = readImportReport(data, this.i.id);
		if (!report) {
			this.logger.warn(`Import completed but missing transfer metadata, skipping validation. Received keys: ${Object.keys(data).join(", ")}`);
			this.logger.warn(`  transfer_id=${data.transfer_id} (type=${typeof data.transfer_id}), source_instance_id=${data.source_instance_id} (type=${typeof data.source_instance_id})`);
			return;
		}

		// A lost report is not a verdict. The game keeps it, and the controller asks for it.
		if (report.kind === "transfer") {
			const { event } = report;
			try {
				await this.i.sendTo("controller", new messages.TransferValidationEvent(event));
				this.logger.info(`Validation event sent for transfer ${event.transferId}: success=${event.success}`);
			} catch (err: unknown) {
				this.logger.error(`Failed to send the validation of transfer ${event.transferId}; the controller asks for it: ${getErrorMessage(err)}`);
			}
			return;
		}

		const { event } = report;
		if (!event.success) this.logger.error(`Import operation ${event.operationId} FAILED on ${data.platform_name}: ${event.error}`);
		try {
			await this.i.sendTo("controller", new messages.ImportOperationCompleteEvent(event));
			await this.handlePlatformStateChanged({ platform_name: event.platformName, force_name: report.forceName });
		} catch (emitErr: unknown) {
			this.logger.error(`Failed to forward import operation completion for ${event.operationId}: ${getErrorMessage(emitErr)}`);
		}
	}

	async handleDestinationTransferGate(request: { transferId: string; action: "verify" | "go_live" | "discard"; passengers?: messages.PassengerManifestEntry[] }): Promise<ReturnType<typeof messages.DestinationTransferGateRequest.Response.fromJSON>> {
		return this.withTiming(request.transferId, undefined, "Destination transfer gate", async () => {
			try {
				const response = JSON.parse(await this.lua.destinationTransferGate(request.transferId, request.action, request.passengers));
				if (response.success !== true) {
					return {
						success: false,
						error: String(response.error || "Destination gate refused"),
						...(isDestinationGateFailureCode(response.code) ? { code: response.code } : {}),
					};
				}
				if (request.action !== "verify") {
					const warnings = readArrivalWarnings(response.result?.warnings);
					const name = request.action === "go_live" ? response.result?.platform_name : undefined;
					return { success: true, ...(warnings.length ? { warnings } : {}),
						...(typeof name === "string" ? { arrivalName: name } : {}) };
				}
				const reply: ReturnType<typeof messages.DestinationTransferGateRequest.Response.fromJSON> = { success: true };
				if (isLineage(response.lineage) && isGeneration(response.generation)) { reply.lineage = response.lineage; reply.generation = response.generation; }
				if (response.localCopy === true) reply.localCopy = true;
				return reply;
			} catch (error) {
				return { success: false, error: getErrorMessage(error) };
			}
		});
	}

	async handleDeleteSourcePlatform(request: { platformIndex: number; platformName: string; forceName?: string; exportId?: string | null }) {
		return this.withTiming(request.exportId ? makeCanonicalTransferId(this.i.id, request.exportId) : "source-delete", request.exportId ?? undefined, "handleDeleteSourcePlatform", () => this.handleDeleteSourcePlatformMeasured(request));
	}

	async handleDeleteSourcePlatformMeasured(request: { platformIndex: number; platformName: string; forceName?: string; exportId?: string | null }): Promise<messages.SimpleResponse & { passengers?: messages.PassengerManifestEntry[] }> {
		const platformIndex = coercePlatformIndex(request.platformIndex);
		this.logger.info(`Deleting source platform: index ${platformIndex} ('${request.platformName}', export ${request.exportId ?? "—"})`);

		if (platformIndex === null) {
			const error = `invalid platformIndex: ${String(request.platformIndex)}`;
			this.logger.error(`Refusing source delete — ${error}`);
			return { success: false, error };
		}

		try {
			if (!request.exportId) return { success: false, error: "Source retirement requires an export identity" };
			const forceName = String(request.forceName || "player");
			const identity = await this.sourceRecoveryCall("identity", platformIndex, forceName, request.exportId);
			let retirement: SourceRetirement;
			if (identity.missing === true) {
				const prior = this.retirementJournal.snapshot().retirements.find(record => record.exportId === request.exportId
					&& record.platformIndex === platformIndex && record.forceName === forceName);
				if (!prior) return { success: false, error: "Missing source has no external retirement evidence" };
				retirement = prior;
			} else {
				retirement = { platformUid: identity.platformUid, surfaceIndex: identity.surfaceIndex,
					platformIndex, forceName, exportId: request.exportId,
					...(isLineage(identity.lineage) && isGeneration(identity.generation) ? { lineage: identity.lineage, generation: identity.generation } : {}),
					...(Number.isSafeInteger(identity.hubUnitNumber) && identity.hubUnitNumber! > 0 ? { hubUnitNumber: identity.hubUnitNumber } : {}) };
				await this.retirementJournal.retire(retirement);
			}
			const result = await this.lua.deleteSourcePlatform(
				platformIndex,
				String(request.platformName || ""),
				String(request.forceName || "player"),
				request.exportId ?? null,
				retirement.platformUid,
			);

			const trimmedResult = result.trim();
			if (trimmedResult === "SUCCESS") {
				this.logger.info(`Platform ${request.platformName} deleted successfully`);
				let passengers: messages.PassengerManifestEntry[];
				try {
					passengers = await this.lua.passengerManifest(request.exportId);
				} catch (err: unknown) {
					const error = `Source deleted; passenger manifest unavailable: ${getErrorMessage(err)}`;
					this.logger.error(error);
					return { success: false, error };
				}
				return { success: true, passengers };
			}
			const error = trimmedResult.replace("ERROR:", "");
			this.logger.error(`Failed to delete platform: ${error}`);
			return { success: false, error };

		} catch (err: unknown) {
			const errMsg = getErrorMessage(err);
			this.logger.error(`Error deleting platform: ${errMsg}`);
			return { success: false, error: errMsg };
		}
	}

	async handleUnlockSourcePlatform(request: { platformIndex: number; platformName?: string; operationId?: string }) {
		return this.withTiming(request.operationId || `unlock:${randomUUID()}`, undefined, "Source unlock handling", () => this.handleUnlockSourcePlatformMeasured(request));
	}

	async handleUnlockSourcePlatformMeasured(request: { platformIndex: number; platformName?: string; operationId?: string }) {
		const platformIndex = coercePlatformIndex(request.platformIndex);
		this.logger.info(`Unlocking source platform for rollback: index ${platformIndex}`);

		if (platformIndex === null) {
			const error = `invalid platformIndex: ${String(request.platformIndex)}`;
			this.logger.warn(`Cannot unlock — ${error}`);
			return { success: false, error };
		}

		try {
			const identity = request.operationId ? parseCanonicalTransferId(request.operationId) : null;
			const sourceJobId = identity?.sourceInstanceId === this.i.id ? identity.sourceJobId : undefined;
			if (!sourceJobId) return { success: false, error: "Source unlock requires this instance's canonical job identity" };
			const result = await this.lua.unlockPlatform(platformIndex, undefined, sourceJobId);

			if (result.trim() === "SUCCESS") {
				this.logger.info(`Platform index ${platformIndex} unlocked successfully`);
				return { success: true };
			}
			const error = result.trim().replace("ERROR:", "");
			this.logger.warn(`Failed to unlock platform: ${error}`);
			return { success: false, error };

		} catch (err: unknown) {
			const errMsg = getErrorMessage(err);
			this.logger.error(`Error unlocking platform: ${errMsg}`);
			return { success: false, error: errMsg };
		}
	}

	async handleGetSourceTransferLockState(request: { transferId: string; platformIndex: number; platformName: string; forceName?: string }) {
		const platformIndex = coercePlatformIndex(request.platformIndex);
		if (platformIndex === null) {
			return { state: "identity_mismatch", transferId: request.transferId, error: `invalid platformIndex: ${String(request.platformIndex)}` };
		}
		try {
			const result = await this.lua.getSourceTransferLockState(
				request.transferId,
				platformIndex,
				String(request.platformName || ""),
				String(request.forceName || "player"),
			);
			return parseSourceTransferLockStateJson(result.trim());
		} catch (err: unknown) {
			return { state: "unknown/offline", transferId: request.transferId, error: getErrorMessage(err) };
		}
	}
	async handleTransferStatusUpdate(request: { transferId?: string; message: string; color?: string | null }) {
		this.logger.info(`Transfer status: ${request.message}`);
		const identity = parseCanonicalTransferId(request.transferId);
		if (identity?.sourceInstanceId === this.i.id) await this.reportRouteTransferFailure(identity.sourceJobId, String(request.message ?? ""));

		try {
			const colorMap: Record<string, string> = {
				green: "{0, 1, 0}",
				yellow: "{1, 1, 0}",
				red: "{1, 0, 0}",
				blue: "{0, 0.5, 1}",
				white: "{1, 1, 1}",
			};

			const colorCode = colorMap[request.color || ""] || "{1, 1, 1}";

			await this.lua.printToGame(String(request.message ?? ""), colorCode);

			return { success: true };

		} catch (err: unknown) {
			const errMsg = getErrorMessage(err);
			this.logger.error(`Error displaying transfer status: ${errMsg}`);
			return { success: false, error: errMsg };
		}
	}

	validateInstanceConfiguration() {
		const scriptCommandsEnabled = this.i.config.get("factorio.enable_script_commands");
		if (!scriptCommandsEnabled) {
			throw new Error("Surface Export requires factorio.enable_script_commands to be enabled");
		}
	}
}

export default InstancePlugin.fromContext;
