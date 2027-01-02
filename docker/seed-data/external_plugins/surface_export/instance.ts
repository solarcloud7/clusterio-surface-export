import fs from "fs";
import { randomUUID } from "node:crypto";
import { readSettings } from "./shared/running-settings.js";
import { readEntityEvidence } from "./lib/history/entity-evidence.js";
import { parseLuaTiming, TIMING_MARKER, TimingClock, timingContext } from "./lib/history/timing.js";
import { type Logger, type ParsedFactorioOutput } from "@clusterio/lib";
import type { Instance, InstancePluginContext } from "@clusterio/host";
import type { ExportData, ExportResult, ImportResult } from "./messages.js";
import * as messages from "./messages.js";
import { getErrorMessage, makeCanonicalTransferId, PLUGIN_NAME } from "./helpers.js";
import { readArrivalWarnings } from "./lib/history/arrival-warnings.js";
import { FailureLog } from "./lib/common/failure-log.js";
import { LuaInterface } from "./lib/game/lua-interface.js";
import { SourceRetirementJournal, type SourceRetirement } from "./lib/transfers/source-retirement-journal.js";
import type { PlatformFacts } from "./lib/lineage/lineage-classifier.js";
import type { InstanceRecoveryStatus } from "./shared/recovery.js";
import {
	PLANET_REPORT_RETRY_MS,
	PLANET_REPORT_MAX_RETRY_MS,
	retryPause,
	parseLuaJson,
	sourceRecoveryCall,
	finishStartupCheck,
	reconcileSourceRetirements,
	platformFacts,
	handleLineageCandidatesRequest,
	handleApplyLineageResolutionRequest,
	handleLineagePresenceRequest,
	type SourceRecoveryReplies,
} from "./lib/game/instance-recovery.js";
import {
	handleExportComplete,
	handleExportCompleteMeasured,
	startControllerTransfer,
	handleImportFileRequest,
	exportPlatform,
	handleReadExportRequest,
	getExportData,
	importPlatform,
	importPlatformFromFile,
	handleExportPlatformRequest,
	handleImportBlueprintPlatformRequest,
	handleImportPlatformRequest,
	handleImportPlatformRequestMeasured,
	handleImportCompleteValidation,
	handleImportCompleteValidationMeasured,
	handleDestinationTransferGate,
	handleDeleteSourcePlatform,
	handleDeleteSourcePlatformMeasured,
	handleUnlockSourcePlatform,
	handleUnlockSourcePlatformMeasured,
	handleGetSourceTransferLockState,
	handleTransferStatusUpdate,
	type PermissiveInstanceLink,
} from "./lib/game/instance-transfer-ops.js";

export { PLANET_REPORT_RETRY_MS, PLANET_REPORT_MAX_RETRY_MS };

export class InstancePlugin {
	private static readonly instances = new WeakMap<Instance, InstancePlugin>();

	constructor(readonly instance: Instance, readonly logger: Logger,
		adapters: { lua?: LuaInterface; retirementJournal?: SourceRetirementJournal } = {}) {
		this.lua = adapters.lua ?? new LuaInterface({
			sendRcon: (command, expectEmpty) => instance.sendRcon(command, expectEmpty, PLUGIN_NAME),
		}, logger);
		this.retirementJournal = adapters.retirementJournal
			?? new SourceRetirementJournal(instance.path("surface_export_source_retirements.json"));
	}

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

	get i(): Instance { return this.instance; }
	get link(): PermissiveInstanceLink { return this.instance as unknown as PermissiveInstanceLink; }
	cfg<T = unknown>(key: string): T {
		return (this.instance.config as { get(k: string): unknown }).get(key) as T;
	}
	readonly lua: LuaInterface;
	readonly retirementJournal: SourceRetirementJournal;
	/** Settles when this start finishes, is refused, or observes a replaced runtime. */
	startup: Promise<void> = Promise.resolve();
	retirementLoadError?: string;
	timingEpoch = randomUUID();
	recoveryStatus?: InstanceRecoveryStatus;
	/** The running or last startup check. An event of the controller's connection ends its right to go on. */
	startupCheck?: { interrupted: boolean; controllerBack: boolean };
	startupCheckFailures = 0;
	endStartupPause: (() => void) | null = null;
	appliedPlanets: string[] | null = null;
	private planetReportTimer: ReturnType<typeof setTimeout> | null = null;
	private planetReportFailures = 0;
	private planetReportProblem?: string;
	private planetReportGeneration = 0;
	blueprintImportRunning = false;
	inFlightImports = new Map<string, number>();
	private appliedDebugMode?: boolean;
	private appliedAutoPause: boolean | null = null;
	private unsentWarnings?: Set<{ transferId: string; warnings: messages.ArrivalWarning[] }>;
	private sendingWarnings?: Promise<void>;
	private warningFailures?: FailureLog;

	async withTiming<T>(jobId: string, exportId: string | undefined, stage: string, fn: () => Promise<T>): Promise<T> {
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
		this.startup = this.startRuntime(epoch).catch(error => {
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

	assertRecoveryRuntime(epoch: string) {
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

	sourceRecoveryCall<Action extends keyof SourceRecoveryReplies>(action: Action, ...args: Array<string | number | boolean | null>): Promise<SourceRecoveryReplies[Action]> {
		return sourceRecoveryCall(this, action, ...args);
	}

	finishStartupCheck(epoch: string): Promise<void> {
		return finishStartupCheck(this, epoch);
	}

	reconcileSourceRetirements(epoch: string): Promise<void> {
		return reconcileSourceRetirements(this, epoch);
	}

	platformFacts(entry: Record<string, unknown>, retirements: SourceRetirement[], protectedIndexes: number[]): PlatformFacts {
		return platformFacts(entry, retirements, protectedIndexes);
	}

	parseLuaJson(raw: string, action: string): Record<string, unknown> {
		return parseLuaJson(raw, action);
	}

	handleLineageCandidatesRequest(request: messages.LineageCandidatesRequest) {
		return handleLineageCandidatesRequest(this, request);
	}

	handleApplyLineageResolutionRequest(request: messages.ApplyLineageResolutionRequest) {
		return handleApplyLineageResolutionRequest(this, request);
	}

	handleLineagePresenceRequest(request: messages.LineagePresenceRequest) {
		return handleLineagePresenceRequest(this, request);
	}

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
			const resp = await this.link.sendTo<{ instances?: messages.RosterInstance[] }>(
				"controller",
				new messages.GetInstanceRosterRequest({ instanceId: this.i.id }),
			);
			const instances = resp?.instances || [];
			await this.lua.pushTeleportRoster(JSON.stringify({ instances }));
			this.logger.info(`Teleport roster pushed to Lua: ${instances.length} instance(s)`);
		} catch (err: unknown) {
			this.logger.error(`Teleport roster request failed: ${getErrorMessage(err)}`);
		}
	}

	private async pullGatewayConfig() {
		const resp = await this.link.sendTo<Partial<messages.GatewayConfigPayload> | undefined>(
			"controller",
			new messages.GetGatewayConfigRequest({ instanceId: this.i.id, planets: this.appliedPlanets ?? undefined }),
		);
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
		// Keep the one retry outside Clusterio's bounded startup hook.
		setTimeout(() => {
			void this.pullGatewayConfig().catch((err: unknown) => {
				this.logger.error(
					`Gateway config pull FAILED after retry — this instance is running NO gateway config: `
					+ getErrorMessage(err));
			});
		}, 10_000);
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

	handleExportComplete(data: Record<string, unknown>) {
		return handleExportComplete(this, data);
	}

	handleExportCompleteMeasured(data: Record<string, unknown>) {
		return handleExportCompleteMeasured(this, data);
	}

	startControllerTransfer(exportId: string, targetInstanceId: number, platformIndex: number, platformName: string) {
		return startControllerTransfer(this, exportId, targetInstanceId, platformIndex, platformName);
	}

	handleImportFileRequest(data: Record<string, unknown>) {
		return handleImportFileRequest(this, data);
	}

	exportPlatform(platformIndex: number, forceName = "player", targetInstanceId: number | null = null, operationId?: string, platformUid?: string): Promise<ExportResult> {
		return exportPlatform(this, platformIndex, forceName, targetInstanceId, operationId, platformUid);
	}

	handleReadExportRequest(request: messages.ReadExportRequest) {
		return handleReadExportRequest(this, request);
	}

	getExportData(exportId: string): Promise<ExportData | null> {
		return getExportData(this, exportId);
	}

	importPlatform(exportData: ExportData, forceName = "player"): Promise<ImportResult> {
		return importPlatform(this, exportData, forceName);
	}

	importPlatformFromFile(filename: string, platformName: string | null = null, forceName = "player", requestedBy: number | null = null): Promise<ImportResult> {
		return importPlatformFromFile(this, filename, platformName, forceName, requestedBy);
	}

	handleExportPlatformRequest(request: { operationId?: string; platformUid?: string; platformIndex: number; forceName?: string; targetInstanceId?: number | null }) {
		return handleExportPlatformRequest(this, request);
	}

	handleImportBlueprintPlatformRequest(request: { blueprintString: string; platformName: string; targetPlanet: string }) {
		return handleImportBlueprintPlatformRequest(this, request);
	}

	handleImportPlatformRequest(request: { exportData: ExportData; forceName?: string; targetPlanet?: string | null }) {
		return handleImportPlatformRequest(this, request);
	}

	handleImportPlatformRequestMeasured(request: { exportData: ExportData; forceName?: string; targetPlanet?: string | null }) {
		return handleImportPlatformRequestMeasured(this, request);
	}

	handleImportCompleteValidation(data: Record<string, unknown>) {
		return handleImportCompleteValidation(this, data);
	}

	handleImportCompleteValidationMeasured(data: Record<string, unknown>) {
		return handleImportCompleteValidationMeasured(this, data);
	}

	handleDestinationTransferGate(request: { transferId: string; action: "verify" | "go_live" | "discard"; passengers?: messages.PassengerManifestEntry[] }) {
		return handleDestinationTransferGate(this, request);
	}

	handleDeleteSourcePlatform(request: { platformIndex: number; platformName: string; forceName?: string; exportId?: string | null }) {
		return handleDeleteSourcePlatform(this, request);
	}

	handleDeleteSourcePlatformMeasured(request: { platformIndex: number; platformName: string; forceName?: string; exportId?: string | null }) {
		return handleDeleteSourcePlatformMeasured(this, request);
	}

	handleUnlockSourcePlatform(request: { platformIndex: number; platformName?: string; operationId?: string }) {
		return handleUnlockSourcePlatform(this, request);
	}

	handleUnlockSourcePlatformMeasured(request: { platformIndex: number; platformName?: string; operationId?: string }) {
		return handleUnlockSourcePlatformMeasured(this, request);
	}

	handleGetSourceTransferLockState(request: { transferId: string; platformIndex: number; platformName: string; forceName?: string }) {
		return handleGetSourceTransferLockState(this, request);
	}

	handleTransferStatusUpdate(request: { transferId?: string; message: string; color?: string | null }) {
		return handleTransferStatusUpdate(this, request);
	}

	validateInstanceConfiguration() {
		const scriptCommandsEnabled = this.i.config.get("factorio.enable_script_commands");
		if (!scriptCommandsEnabled) {
			throw new Error("Surface Export requires factorio.enable_script_commands to be enabled");
		}
	}
}

export default InstancePlugin.fromContext;
