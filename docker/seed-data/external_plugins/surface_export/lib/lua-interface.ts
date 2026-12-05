import { timed, timedSync } from "./timing.js";
import { normalizeSectionExport, prepareSectionImport } from "./section-codec.js";
import { escapeString } from "@clusterio/lib";
import type { ExportData, PassengerCarry, PassengerManifestEntry } from "../messages.js";
import { UploadSessions, type UploadReceipt } from "./upload-session.js";
import {
	chunkify,
	GATEWAY_CONFIG_SINGLE_LIMIT, GATEWAY_CONFIG_CHUNK_SIZE,
	toAsciiJson, simpleChecksum, bracketWrap, getErrorMessage,
	type FactorioInstance,
} from "../helpers.js";

type RconHost = FactorioInstance;

interface ChunkLogger {
	info(message: string): void;
	verbose(message: string): void;
}

export interface LuaConfigure {
	batchSize: number;
	maxConcurrentJobs: number;
	showProgress: boolean;
	debugMode: boolean;
	debugDestinationSnapshot?: boolean;
	profileBatches?: boolean;
	sectionedCodec?: boolean;
	beltBatchSize?: number;
	beltCaptureBudget?: number;
	beltTrace?: boolean;
	maxExportCacheSize: number;
}

export class LuaInterface {
	private readonly host: RconHost;
	private sectionedCodec = false;
	readonly uploads: UploadSessions;
 constructor(host: RconHost, private readonly logger: ChunkLogger) {
  this.host = { sendRcon: (command, expectEmpty) => timed("RCON request round trip", "round-trip", () => host.sendRcon(command, expectEmpty)) };
  this.uploads = new UploadSessions(async (action, request) => this.protocolCall("upload_session_json", request, action), message => this.logger.info(message));
 }

	async configure(cfg: LuaConfigure): Promise<void> {
		if (!Number.isInteger(cfg.batchSize) || cfg.batchSize < 1 || !Number.isInteger(cfg.maxConcurrentJobs) || cfg.maxConcurrentJobs < 1) {
			throw new Error("Lua batch size and shared job budget must be positive integers");
		}
		this.sectionedCodec = cfg.sectionedCodec === true;
		const beltBudget = cfg.beltBatchSize ?? 500;
		if (!Number.isInteger(beltBudget) || beltBudget < 1 || beltBudget > 1_000_000) {
			throw new Error("belt_batch_size must be an integer from 1 to 1000000");
		}
		const captureBudget = cfg.beltCaptureBudget ?? 100;
		if (!Number.isInteger(captureBudget) || captureBudget < 1 || captureBudget > 1_000_000) {
			throw new Error("belt_capture_budget must be an integer from 1 to 1000000");
		}
		const script = `/sc ` +
			`if remote.interfaces["surface_export"] and remote.interfaces["surface_export"]["configure"] then ` +
			`remote.call("surface_export", "configure", {` +
			`batch_size=${cfg.batchSize}, ` +
			`belt_batch_size=${beltBudget}, belt_capture_budget=${captureBudget}, belt_trace=${cfg.beltTrace === true}, ` +
			`max_concurrent_jobs=${cfg.maxConcurrentJobs}, ` +
			`show_progress=${cfg.showProgress}, ` +
			`debug_mode=${cfg.debugMode}, ` +
			`debug_destination_snapshot=${cfg.debugDestinationSnapshot === true}, ` +
			`profile_batches=${cfg.profileBatches === true}, sectioned_codec=${this.sectionedCodec}, ` +
			`max_export_cache_size=${cfg.maxExportCacheSize}` +
			`}); rcon.print(helpers.table_to_json({configured=storage.surface_export_configuration_received == true, debugMode=storage.surface_export_config.debug_mode == true})) ` +
			`end`;
		const response = JSON.parse((await this.host.sendRcon(script)).trim());
		if (response?.configured !== true || response.debugMode !== (cfg.debugMode === true)) {
			throw new Error("Lua debug configuration acknowledgement does not match");
		}
	}

	async configureGateways(gatewaysJson: string, activeGatewaysJson?: string): Promise<{ gateways: number }> {
		const asciiJson = toAsciiJson(gatewaysJson);
		const activeArg = activeGatewaysJson ? `, ${bracketWrap(toAsciiJson(activeGatewaysJson))}` : "";
		const expectedGateways = Object.keys(JSON.parse(gatewaysJson) as Record<string, unknown>).length;
		const expectedBytes = asciiJson.length;

		const singleScript = this.gatewayRemoteScript(
			`remote.call("surface_export", "configure_gateways", ${bracketWrap(asciiJson)}${activeArg})`);
		if (Buffer.byteLength(singleScript, "utf8") <= GATEWAY_CONFIG_SINGLE_LIMIT) {
			const reply = await this.callGatewayRemote(singleScript, "apply");
			this.verifyGatewayEcho(reply, expectedGateways, expectedBytes);
			return { gateways: expectedGateways };
		}

		const token = `gwcfg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
		const chunks = chunkify(GATEWAY_CONFIG_CHUNK_SIZE, asciiJson);
		const checksum = simpleChecksum(asciiJson);
		await this.callGatewayRemote(this.gatewayRemoteScript(
			`remote.call("surface_export", "configure_gateways_begin", "${token}", ${chunks.length}, "${checksum}")`),
		"begin");
		for (let i = 0; i < chunks.length; i++) {
			await this.callGatewayRemote(this.gatewayRemoteScript(
				`remote.call("surface_export", "configure_gateways_chunk", "${token}", ${i + 1}, ${bracketWrap(chunks[i])})`),
			`chunk ${i + 1}/${chunks.length}`);
		}
		const commit = await this.callGatewayRemote(this.gatewayRemoteScript(
			`remote.call("surface_export", "configure_gateways_commit", "${token}"${activeArg})`), "commit");
		this.verifyGatewayEcho(commit, expectedGateways, expectedBytes);
		this.logger.info(`Gateway config pushed in ${chunks.length} chunk(s): `
			+ `${expectedGateways} gateway(s), ${expectedBytes} bytes`);
		return { gateways: expectedGateways };
	}

	async configureCommunity(discordInvite: string): Promise<void> {
		const raw = String(await this.host.sendRcon(`/sc if remote.interfaces["surface_export"] and remote.interfaces["surface_export"]["configure_community"] then `
			+ `rcon.print(helpers.table_to_json(remote.call("surface_export", "configure_community", "${escapeString(discordInvite)}"))) end`) || "").trim();
		let response: { success?: unknown; discord_invite?: unknown };
		try {
			response = JSON.parse(raw) as { success?: unknown; discord_invite?: unknown };
		} catch (err: unknown) {
			throw new Error(`Community configuration returned a non-JSON reply "${raw.slice(0, 200)}" (${getErrorMessage(err)})`);
		}
		if (response?.success !== true || response.discord_invite !== discordInvite.trim()) {
			throw new Error(`Community configuration was not applied: ${raw.slice(0, 200)}`);
		}
	}

	async configurePassengerCarry(carry: PassengerCarry): Promise<void> {
		const armor = carry.armor === true;
		const inventory = carry.inventory === true;
		const script = `/sc ` +
			`if remote.interfaces["surface_export"] and remote.interfaces["surface_export"]["configure"] then ` +
			`remote.call("surface_export", "configure", {passenger_carry_armor=${armor}, passenger_carry_inventory=${inventory}}); ` +
			`rcon.print(helpers.table_to_json({armor=storage.surface_export_config.passenger_carry_armor == true, inventory=storage.surface_export_config.passenger_carry_inventory == true})) ` +
			`end`;
		const raw = String(await this.host.sendRcon(script) || "").trim();
		let response: { armor?: unknown; inventory?: unknown };
		try {
			response = JSON.parse(raw) as { armor?: unknown; inventory?: unknown };
		} catch (err: unknown) {
			throw new Error(`Passenger carry configuration returned a non-JSON reply "${raw.slice(0, 200)}" (${getErrorMessage(err)})`);
		}
		if (response?.armor !== armor || response.inventory !== inventory) {
			throw new Error(`Passenger carry acknowledgement does not match: applied armor=${String(response?.armor)} inventory=${String(response?.inventory)}, `
				+ `expected armor=${armor} inventory=${inventory}`);
		}
	}

	private gatewayRemoteScript(remoteCallExpr: string): string {
		return `/sc if not (remote.interfaces["surface_export"] `
			+ `and remote.interfaces["surface_export"]["configure_gateways"]) then `
			+ `rcon.print('{"ok":false,"error":"surface_export configure_gateways remote missing (module not loaded)"}') `
			+ `else local ok, res = pcall(function() return ${remoteCallExpr} end) `
			+ `if ok then rcon.print(helpers.table_to_json(res)) `
			+ `else rcon.print(helpers.table_to_json({ ok = false, error = tostring(res) })) end end`;
	}

	private async callGatewayRemote(script: string, phase: string): Promise<Record<string, unknown>> {
		const raw = await this.host.sendRcon(script);
		const line = String(raw || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean).at(-1) || "";
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(line) as Record<string, unknown>;
		} catch (err: unknown) {
			throw new Error(`gateway config ${phase}: non-JSON reply "${line.slice(0, 200)}" (${getErrorMessage(err)})`);
		}
		if (parsed.ok !== true) {
			throw new Error(`gateway config ${phase} failed: ${String(parsed.error ?? "unknown")}`);
		}
		return parsed;
	}

	private verifyGatewayEcho(reply: Record<string, unknown>, gateways: number, bytes: number): void {
		if (reply.gateways !== gateways || reply.bytes !== bytes) {
			throw new Error(`gateway config echo-verify failed: instance applied `
				+ `gateways=${String(reply.gateways)} bytes=${String(reply.bytes)}, `
				+ `expected gateways=${gateways} bytes=${bytes}`);
		}
	}

	async pushTeleportRoster(rosterJson: string): Promise<void> {
		const script = `/sc ` +
			`if remote.interfaces["surface_export"] and remote.interfaces["surface_export"]["teleport_roster_update"] then ` +
			`remote.call("surface_export", "teleport_roster_update", "${escapeString(rosterJson)}") ` +
			`end`;
		const MAX_RCON_COMMAND_BYTES = 7000;
		if (Buffer.byteLength(script, "utf8") > MAX_RCON_COMMAND_BYTES) {
			throw new Error(
				`Teleport roster command is ${Buffer.byteLength(script, "utf8")} bytes (> ${MAX_RCON_COMMAND_BYTES}); ` +
				`too many instances for a single RCON push — chunk the roster (see configure_gateways_begin).`,
			);
		}
		await this.host.sendRcon(script, true);
	}

	async relayRouteAlert(request: { alert: import("../messages.js").RouteAlert; sourceInstanceId: number; sourceName: string }): Promise<import("../messages.js").SimpleResponse> {
		const payload = JSON.stringify({ ...request.alert, sourceInstanceId: request.sourceInstanceId, sourceName: request.sourceName });
		const raw = await this.host.sendRcon(`/sc rcon.print(helpers.table_to_json(remote.call("surface_export", "route_alert_remote", "${escapeString(payload)}")))`);
		return JSON.parse(raw.trim());
	}

	async routeTransferFailed(jobId: string, failure: string): Promise<import("../messages.js").SimpleResponse> {
		const args = [jobId, failure].map(value => `"${escapeString(value)}"`).join(", ");
		const raw = await this.host.sendRcon(`/sc rcon.print(helpers.table_to_json(remote.call("surface_export", "route_transfer_failed", ${args})))`);
		return JSON.parse(raw.trim());
	}

	async announcePlayerTravel(request: { playerName: string; sourceName: string; targetName: string }): Promise<import("../messages.js").SimpleResponse> {
		const args = [request.playerName, request.sourceName, request.targetName].map(value => `"${escapeString(value)}"`).join(", ");
		const raw = await this.host.sendRcon(`/sc rcon.print(helpers.table_to_json(remote.call("surface_export", "announce_player_travel", ${args})))`);
		return JSON.parse(raw.trim());
	}

	async exportPlatform(platformIndex: number, forceName: string, targetArg: string, operationId?: string, platformUid?: string): Promise<string> {
		const uidArg = platformUid ? `"${escapeString(platformUid)}"` : "nil";
		const operationArg = operationId ? `"${escapeString(operationId)}"` : "nil";
		return this.host.sendRcon(
			`/sc local export_id, err = remote.call("surface_export", "export_platform", ${platformIndex}, "${escapeString(forceName)}", ${targetArg}, ${operationArg}, ${uidArg}); ` +
			`if export_id then rcon.print(export_id) else rcon.print("EXPORT_FAILED:" .. tostring(err or "unknown")) end`,
		);
	}

	async getExportJson(exportId: string): Promise<Record<string, unknown> | null> {
		const result = await this.host.sendRcon(
			`/sc rcon.print(remote.call("surface_export", "get_export_json", "${escapeString(exportId)}"))`,
		);
		const jsonText = String(result || "").trim();
		if (!jsonText || jsonText === "null") {
			return null;
		}
		const parsed = timedSync("Artifact JSON decoding", () => JSON.parse(jsonText));
		return parsed && typeof parsed === "object" ? normalizeSectionExport(parsed as Record<string, unknown>) : null;
	}

	async listExportsJson(): Promise<string[]> {
		const result = await this.host.sendRcon(
			"/sc rcon.print(remote.call(\"surface_export\", \"list_exports_json\"))",
		);
		return JSON.parse(result) as string[];
	}

	async listPlatformsJson(forceName: string): Promise<Record<string, unknown>[]> {
		const result = await this.host.sendRcon(
			`/sc rcon.print(remote.call("surface_export", "list_platforms_json", "${escapeString(forceName)}"))`,
		);
		const parsed = JSON.parse(result);
		return Array.isArray(parsed) ? parsed as Record<string, unknown>[] : [];
	}

	async importPlatformChunked(
		targetName: string,
		forceName: string,
		exportData: ExportData | Record<string, unknown>,
	): Promise<UploadReceipt> {
		const transportData = this.sectionedCodec
			? await timed("Sectioned payload preparation", "inclusive", () => prepareSectionImport(exportData)) : exportData;
		return this.uploads.send(String(exportData._operationId || exportData._transferId || ""), targetName, forceName, transportData);
	}

	private async protocolCall<T>(endpoint: string, request: unknown, action?: string): Promise<T> {
		let envelope = request;
		let rawChunk = "";
		if (action === "chunk" && request && typeof request === "object" && "data" in request && typeof request.data === "string") {
			const {data, ...metadata} = request;
			envelope = metadata;
			rawChunk = `, ${bracketWrap(data)}`;
		}
		const args = `${action ? `"${escapeString(action)}", ` : ""}${bracketWrap(toAsciiJson(JSON.stringify(envelope)))}${rawChunk}`;
		const raw = await this.host.sendRcon(`/sc rcon.print(remote.call("surface_export", "${endpoint}", ${args}))`);
		const response = JSON.parse(raw.trim());
		if (response?.success === false) throw new Error(response.error || "Lua protocol request rejected");
		return response as T;
	}

	async jobStatus(jobs: Array<{jobId?: string; operationId?: string}>) {
		return this.protocolCall<import("../shared/job-status.js").JobStatusBatch>("get_job_status_json", {version: 1, jobs});
	}

	async configurePlanetPolicy(settings: import("../shared/planets.js").PlanetSettings, instanceName: string, epoch: string) {
		const {disabledPlanets, defaultPlanet, enabledPlanets} = settings;
		const request = {version: 1, disabledPlanets, defaultPlanet, enabledPlanets, instanceName, epoch};
		const result = await this.protocolCall<typeof request & {success: boolean}>("configure_planet_policy_json", request);
		if (result.success !== true || result.version !== 1 || result.defaultPlanet !== defaultPlanet
			|| result.instanceName !== instanceName || result.epoch !== epoch
			|| !result.disabledPlanets || JSON.stringify(Object.values(result.disabledPlanets)) !== JSON.stringify(disabledPlanets)
			|| !result.enabledPlanets || JSON.stringify(Object.values(result.enabledPlanets)) !== JSON.stringify(enabledPlanets)) {
			throw new Error("Planet policy acknowledgement does not match the requested configuration");
		}
		return result;
	}

	async passengerManifest(jobId: string): Promise<PassengerManifestEntry[]> {
		const raw = String(await this.host.sendRcon(
			`/sc rcon.print(remote.call("surface_export", "passenger_manifest", "${escapeString(jobId)}"))`,
		) || "").trim();
		let response: { success?: unknown; error?: unknown; passengers?: unknown };
		try {
			response = JSON.parse(raw) as { success?: unknown; error?: unknown; passengers?: unknown };
		} catch (err: unknown) {
			throw new Error(`Passenger manifest returned a non-JSON reply "${raw.slice(0, 200)}" (${getErrorMessage(err)})`);
		}
		if (response?.success !== true) {
			throw new Error(`Passenger manifest refused: ${String(response?.error ?? "unknown")}`);
		}
		const passengers = Array.isArray(response.passengers) ? response.passengers as unknown[] : [];
		return passengers.map(entry => {
			const passenger = entry as { name?: unknown; items?: unknown } | null;
			if (!passenger || typeof passenger !== "object" || typeof passenger.name !== "string") {
				throw new Error(`Passenger manifest entry has no player name: ${JSON.stringify(entry)?.slice(0, 200)}`);
			}
			return { ...passenger, name: passenger.name, items: Array.isArray(passenger.items) ? passenger.items as Record<string, unknown>[] : [] };
		});
	}

	private async stagePassengerManifest(transferId: string, passengers: PassengerManifestEntry[]): Promise<void> {
		const chunks = chunkify(GATEWAY_CONFIG_CHUNK_SIZE, toAsciiJson(JSON.stringify(passengers)));
		for (let i = 0; i < chunks.length; i++) {
			const raw = String(await this.host.sendRcon(`/sc rcon.print(remote.call("surface_export", "passenger_manifest_stage", `
				+ `"${escapeString(transferId)}", ${i + 1}, ${chunks.length}, ${bracketWrap(chunks[i])}))`) || "").trim();
			let reply: { ok?: unknown; error?: unknown };
			try {
				reply = JSON.parse(raw) as { ok?: unknown; error?: unknown };
			} catch (err: unknown) {
				throw new Error(`Passenger manifest stage ${i + 1}/${chunks.length}: non-JSON reply "${raw.slice(0, 200)}" (${getErrorMessage(err)})`);
			}
			if (reply?.ok !== true) {
				throw new Error(`Passenger manifest stage ${i + 1}/${chunks.length} failed: ${String(reply?.error ?? "unknown")}`);
			}
		}
	}

	async destinationTransferGate(transferId: string, action: "verify" | "go_live" | "discard", passengers?: PassengerManifestEntry[]): Promise<string> {
		if (action === "go_live" && passengers && passengers.length > 0) {
			await this.stagePassengerManifest(transferId, passengers);
		}
		return this.host.sendRcon(`/sc rcon.print(remote.call("surface_export", "destination_hold_json", `
			+ `"${escapeString(action)}", "${escapeString(transferId)}"))`);
	}

	async resolutionCandidates(): Promise<string> {
		return this.host.sendRcon(`/sc rcon.print(remote.call("surface_export", "resolution_candidates_json"))`);
	}

	async resolutionApply(request: Record<string, unknown>): Promise<string> {
		return this.host.sendRcon(`/sc rcon.print(remote.call("surface_export", "resolution_apply_json", "${escapeString(JSON.stringify(request))}"))`);
	}

	async sourceRecovery(action: "begin" | "reconcile" | "finish" | "identity" | "presence", ...args: Array<string | number | boolean | null>): Promise<string> {
		const values = args.map(value => value === null ? "nil"
			: typeof value === "string" ? `"${escapeString(value)}"` : String(value));
		return this.host.sendRcon(`/sc rcon.print(remote.call("surface_export", "source_recovery_${action}"`
			+ `${values.length ? ", " + values.join(", ") : ""}))`);
	}

	async deleteSourcePlatform(platformIndex: number, platformName: string, forceName: string, exportId?: string | null, platformUid?: string): Promise<string> {
		const jobArg = exportId ? `, "${escapeString(exportId)}"` : ", nil";
		const uidArg = platformUid ? `, "${escapeString(platformUid)}"` : "";
		return this.host.sendRcon(
			`/sc rcon.print(remote.call("surface_export", "delete_platform_for_transfer", ` +
			`${Math.trunc(platformIndex)}, "${escapeString(platformName)}", "${escapeString(forceName)}"${jobArg}${uidArg}))`,
		);
	}

	async getSourceTransferLockState(transferId: string, platformIndex: number, platformName: string, forceName: string): Promise<string> {
		return this.host.sendRcon(
			`/sc rcon.print(remote.call("surface_export", "get_source_transfer_lock_state_json", ` +
			`"${escapeString(transferId)}", ${Math.trunc(platformIndex)}, "${escapeString(platformName)}", "${escapeString(forceName)}"))`,
		);
	}
	async unlockPlatform(platformIndex: number, platformName?: string, sourceJobId?: string): Promise<string> {
		const nameArg = `, ${platformName ? `"${escapeString(platformName)}"` : "nil"}, ${sourceJobId ? `"${escapeString(sourceJobId)}"` : "nil"}`;
		return this.host.sendRcon(
			`/sc ` +
			`local success, err = remote.call("surface_export", "unlock_platform", ${Math.trunc(platformIndex)}${nameArg}); ` +
			`if success then ` +
			`    rcon.print("SUCCESS"); ` +
			`else ` +
			`    rcon.print("ERROR:" .. (err or "Unknown error")); ` +
			`end`,
		);
	}


	async printToGame(message: string, colorCode: string): Promise<void> {
		await this.host.sendRcon(
			`/sc game.print("${escapeString(message)}", ${colorCode})`,
			true,
		);
	}

	async signalReady(): Promise<void> {
		await this.host.sendRcon("/sc rcon.print(\"surface-export-ready\")");
	}
}
