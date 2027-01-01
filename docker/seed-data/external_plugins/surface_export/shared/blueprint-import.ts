export const MAX_COMMAND_BYTES = 3900;
export const CHUNK_CHARS = 3400;
export const DEFAULT_BATCH = 1500;
export const STORAGE_KEY = "surfexp_blueprint_import";
export const HUB = "space-platform-hub";
export const DEFAULT_PLANET = "nauvis";
export const MAX_BLUEPRINT_CHARS = 32 * 1024 * 1024;
// Unpacked. The largest ship in the test save, with 15,250 machines and 43,653 tiles, needs 4.9 MB.
export const MAX_BLUEPRINT_JSON_BYTES = 64 * 1024 * 1024;
export const MAX_PLATFORM_NAME_CHARS = 100;

type Counts = Record<string, number>;
type BlueprintItemRequest = { id?: { name?: string } | string; items?: { in_inventory?: Array<{ count?: number }> } };
type BlueprintEntity = { name: string; items?: BlueprintItemRequest[] };
type BlueprintTile = { name: string };
export type BlueprintBody = { label?: string; version: number; entities?: BlueprintEntity[]; tiles?: BlueprintTile[] };
export type BlueprintJson = { blueprint: BlueprintBody };
export type BlueprintSummary = { label: string; version: string; entities: Counts; tiles: Counts; requestedItems: Counts };
export type BlueprintDescription = { label: string; version: string; entityCount: number; tileCount: number; summary: BlueprintSummary };
export type ImportFileClass = { kind: "export"; data: unknown } | { kind: "blueprint"; text: string; blueprint: BlueprintDescription };

type Reply = Record<string, unknown>;
type Offset = { x: number; y: number };
export type BlueprintImportStep = "version" | "upload" | "build" | "revive" | "fulfill" | "count";
export type BlueprintImportReport = {
	blueprint: string;
	version: string;
	gameVersion: string | null;
	versionLowered: { from: string; to: string } | null;
	platformName: string;
	planet: string;
	chunks: number;
	platformIndex: number | null;
	surface: string | null;
	placement: { tilesSet: number; ghostsPlaced: number; firstOffset: Offset | null; finalOffset: Offset | null } | null;
	entitiesExpected: number;
	entitiesBuilt: number | null;
	tilesExpected: number;
	foundation: number | null;
	revived: number;
	reviveBatches: number;
	ghostsLeft: number | null;
	tileGhostsLeft: number | null;
	modules: { proxies: number; inserted: number; refused: number };
	fulfillBatches: number;
	missing: Counts;
	extra: Counts;
	modulesMissing: Counts;
	foundationMissing: number | null;
	complete: boolean;
	buildMs: number | null;
	elapsedMs: Partial<Record<BlueprintImportStep | "total", number>>;
};
/** What a failed import left behind: the number of the platform, "unknown" if one may exist, or null. */
export function platformLeftBehind({ failedStep, report, outcomeUnknown }: { failedStep?: BlueprintImportStep | null; report?: Pick<BlueprintImportReport, "platformIndex"> | null;
	outcomeUnknown?: boolean }): number | "unknown" | null {
	if (Number.isInteger(report?.platformIndex)) return report!.platformIndex;
	// The game can create the platform and then fail in the same step, before it has told the number.
	return outcomeUnknown || (failedStep && failedStep !== "version" && failedStep !== "upload") ? "unknown" : null;
}
export type BlueprintImportResult = { success: true; report: BlueprintImportReport }
	| { success: false; error: string; failedStep: BlueprintImportStep | null; report: BlueprintImportReport | null };
export type BlueprintImportOptions = {
	text: string;
	name: string;
	planet?: string;
	batch?: number;
	send: (command: string) => Promise<unknown>;
	now?: () => number;
	log?: (line: string) => void;
};

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

function sum(counts: Counts) {
	return Object.values(counts).reduce((total, count) => total + count, 0);
}

export function validateBlueprintJson(json: unknown): BlueprintJson {
	if (!isObject(json)) throw new Error("not a blueprint string: the decoded text is not a JSON object");
	if ("blueprint_book" in json) throw new Error("expected one blueprint, got a blueprint book; import its space-platform blueprints one at a time");
	if ("upgrade_planner" in json) throw new Error("expected one blueprint, got an upgrade planner");
	if ("deconstruction_planner" in json) throw new Error("expected one blueprint, got a deconstruction planner");
	if (!isObject(json.blueprint)) throw new Error(`expected one blueprint, got ${Object.keys(json).join(", ") || "nothing"}`);
	if (!Number.isSafeInteger(json.blueprint.version) || Number(json.blueprint.version) < 0) throw new Error("the blueprint has no readable game version");
	return json as BlueprintJson;
}

export function parseBlueprintJson(text: string): BlueprintJson {
	let json: unknown;
	try { json = JSON.parse(text); }
	catch (error) { throw new Error(`not a blueprint string: ${errorText(error)}`, { cause: error }); }
	return validateBlueprintJson(json);
}

function base64Bytes(text: string): Uint8Array<ArrayBuffer> {
	if (text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
		throw new Error("the text after the version byte is not complete base64");
	}
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

function bytesBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

/** null when the text becomes longer than the limit. A small string can unpack to gigabytes, so stop there. */
async function inflate(bytes: Uint8Array<ArrayBuffer>, maxBytes: number): Promise<string | null> {
	const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
	const decoder = new TextDecoder();
	let text = "";
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel();
			return null;
		}
		text += decoder.decode(value, { stream: true });
	}
}

async function deflate(text: string): Promise<Uint8Array<ArrayBuffer>> {
	return new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
}

export async function decodeBlueprintString(text: string): Promise<BlueprintJson> {
	const trimmed = String(text).trim();
	if (!trimmed.startsWith("0")) throw new Error("not a blueprint string: it must start with the format version 0");
	let decoded: string | null;
	try { decoded = await inflate(base64Bytes(trimmed.slice(1)), MAX_BLUEPRINT_JSON_BYTES); }
	catch (error) { throw new Error(`not a blueprint string: ${errorText(error)}`, { cause: error }); }
	if (decoded === null) throw new Error(`the blueprint is too large: it unpacks to more than ${MAX_BLUEPRINT_JSON_BYTES / 1024 / 1024} MiB. Import a smaller blueprint`);
	return parseBlueprintJson(decoded);
}

export async function encodeBlueprintString(json: BlueprintJson): Promise<string> {
	return "0" + bytesBase64(await deflate(JSON.stringify(json)));
}

export function versionParts(version: number | string | bigint): number[] {
	const value = BigInt(version);
	return [48n, 32n, 16n, 0n].map(shift => Number((value >> shift) & 0xffffn));
}

export function versionNumber([major, minor, patch, build = 0]: number[]): number {
	return Number((BigInt(major) << 48n) | (BigInt(minor) << 32n) | (BigInt(patch) << 16n) | BigInt(build));
}

export function compareVersions(a: number[], b: number[]): number {
	for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] - b[index];
	return 0;
}

export function summarize(json: BlueprintJson): BlueprintSummary {
	const bp = json.blueprint;
	const entities: Counts = {};
	for (const entity of bp.entities || []) entities[entity.name] = (entities[entity.name] || 0) + 1;
	const tiles: Counts = {};
	for (const tile of bp.tiles || []) tiles[tile.name] = (tiles[tile.name] || 0) + 1;
	const modules: Counts = {};
	for (const entity of bp.entities || []) {
		for (const request of entity.items || []) {
			const name = String(typeof request.id === "object" ? request.id?.name : request.id);
			const count = (request.items?.in_inventory || []).reduce((total, slot) => total + (slot.count || 1), 0);
			modules[name] = (modules[name] || 0) + count;
		}
	}
	return { label: (bp.label || "").trim(), version: versionParts(bp.version).join("."), entities, tiles, requestedItems: modules };
}

export function describePlatformBlueprint(json: BlueprintJson): BlueprintDescription {
	const summary = summarize(json);
	if (!summary.entities[HUB]) throw new Error(`the blueprint has no ${HUB}; only space-platform blueprints can be imported`);
	return { label: summary.label, version: summary.version, entityCount: sum(summary.entities), tileCount: sum(summary.tiles), summary };
}

export async function readPlatformBlueprint(text: string): Promise<BlueprintDescription> {
	if (String(text).length > MAX_BLUEPRINT_CHARS) throw new Error(`the blueprint string is longer than ${MAX_BLUEPRINT_CHARS} characters`);
	return describePlatformBlueprint(await decodeBlueprintString(text));
}

export async function classifyImportText(text: string): Promise<ImportFileClass> {
	let data: unknown;
	try { data = JSON.parse(text); }
	catch (error) {
		if (!String(text).trim().startsWith("0")) throw new Error(`The file is neither a JSON export nor a Factorio blueprint string (${errorText(error)})`);
		return { kind: "blueprint", text: String(text).trim(), blueprint: await readPlatformBlueprint(text) };
	}
	return { kind: "export", data };
}

export function planetNameError(planet: string): string | null {
	return /^[a-z0-9_-]+$/i.test(planet) ? null : `the planet must be a planet prototype name, not ${JSON.stringify(planet)}`;
}

export function platformNameError(name: string): string | null {
	if (!name.trim()) return "the platform name is empty";
	if (name.length > MAX_PLATFORM_NAME_CHARS) return `the platform name is longer than ${MAX_PLATFORM_NAME_CHARS} characters`;
	if (/\p{Cc}/u.test(name)) return "the platform name contains control characters";
	return null;
}

export function chunks(text: string, size = CHUNK_CHARS): string[] {
	const parts: string[] = [];
	for (let index = 0; index < text.length; index += size) parts.push(text.slice(index, index + size));
	return parts;
}

export function rconCommand(body: string): string {
	const text = `/sc ${body.replace(/\s*\n\s*/g, " ").trim()}`;
	const bytes = new TextEncoder().encode(text).length;
	if (bytes > MAX_COMMAND_BYTES) throw new Error(`RCON command is ${bytes} bytes; the limit is ${MAX_COMMAND_BYTES}`);
	return text;
}

const reply = (body: string) => `local ok, result = pcall(function()
${body}
end)
rcon.print(helpers.table_to_json(ok and result or {success = false, error = tostring(result)}))`;

export const versionCommand = () => rconCommand(reply(`return {success = true, version = script.active_mods.base}`));

export const uploadCommand = (index: number, part: string) => {
	if (!/^[A-Za-z0-9+/=]*$/.test(part)) throw new Error("upload chunks must be base64");
	return rconCommand(reply(`${index === 1 ? `storage.${STORAGE_KEY} = {}` : `if not storage.${STORAGE_KEY} then error("upload state was lost; start again") end`}
storage.${STORAGE_KEY}[${index}] = "${part}"
return {success = true, chunk = ${index}}`));
};

export const clearCommand = () => rconCommand(reply(`storage.${STORAGE_KEY} = nil
return {success = true}`));

export function buildCommand({ planet, name, expectedChunks }: { planet: string; name: string; expectedChunks: number }) {
	const planetError = planetNameError(planet);
	if (planetError) throw new Error(planetError);
	const nameError = platformNameError(name);
	if (nameError) throw new Error(nameError);
	return rconCommand(reply(`local parts = storage.${STORAGE_KEY}
if not parts or #parts ~= ${expectedChunks} then error("expected ${expectedChunks} uploaded chunks, found " .. tostring(parts and #parts)) end
local inventory = game.create_inventory(1)
local stack = inventory[1]
local imported = stack.import_stack(table.concat(parts))
storage.${STORAGE_KEY} = nil
if imported ~= 0 or not stack.is_blueprint then inventory.destroy() error("import_stack returned " .. tostring(imported)) end
local planet = game.planets[${JSON.stringify(planet)}]
if not planet then inventory.destroy() error("planet ${planet} is not installed") end
local force = game.forces.player
local platform = force.create_space_platform{name = ${JSON.stringify(name)}, planet = planet.name, starter_pack = "space-platform-starter-pack"}
if not platform then inventory.destroy() error("create_space_platform refused") end
platform.apply_starter_pack()
platform.paused = true
local surface = platform.surface
local hub = platform.hub
local hx, hy = math.floor(hub.position.x), math.floor(hub.position.y)
local tiles = {}
local x0, y0, x1, y1 = hx, hy, hx, hy
for _, tile in pairs(stack.get_blueprint_tiles() or {}) do
local x, y = tile.position.x + hx, tile.position.y + hy
tiles[#tiles + 1] = {name = tile.name, position = {x, y}}
x0, y0, x1, y1 = math.min(x0, x), math.min(y0, y), math.max(x1, x), math.max(y1, y)
end
for cx = math.floor(x0 / 32) - 1, math.floor(x1 / 32) + 1 do for cy = math.floor(y0 / 32) - 1, math.floor(y1 / 32) + 1 do surface.request_to_generate_chunks({cx * 32 + 16, cy * 32 + 16}, 0) end end
surface.force_generate_chunk_requests()
surface.set_tiles(tiles, true, false, true, false)
local min_x, min_y
for _, entity in pairs(stack.get_blueprint_entities() or {}) do
if entity.name ~= "${HUB}" then
min_x = math.min(min_x or entity.position.x, entity.position.x)
min_y = math.min(min_y or entity.position.y, entity.position.y)
end
end
local function place(x, y)
local ghosts = {}
for _, entity in pairs(stack.build_blueprint{surface = surface, force = force, position = {x, y}, build_mode = defines.build_mode.forced, skip_fog_of_war = false}) do
if entity.valid and entity.type == "entity-ghost" then ghosts[#ghosts + 1] = entity end
end
local gx, gy
for _, ghost in pairs(ghosts) do
gx = math.min(gx or ghost.position.x, ghost.position.x)
gy = math.min(gy or ghost.position.y, ghost.position.y)
end
return ghosts, gx and gx - (min_x + hub.position.x) or 0, gy and gy - (min_y + hub.position.y) or 0
end
local ghosts, dx, dy = place(hub.position.x, hub.position.y)
local first = {x = dx, y = dy}
if dx ~= 0 or dy ~= 0 then
for _, ghost in pairs(surface.find_entities_filtered{type = {"entity-ghost", "tile-ghost"}}) do ghost.destroy() end
ghosts, dx, dy = place(hub.position.x - dx, hub.position.y - dy)
end
inventory.destroy()
return {success = true, platformIndex = platform.index, surface = surface.name, hub = hub.position, tilesSet = #tiles, ghosts = #ghosts, firstOffset = first, finalOffset = {x = dx, y = dy}}`));
}

export function reviveCommand({ surface, batch }: { surface: string; batch: number }) {
	return rconCommand(reply(`local surface = game.surfaces[${JSON.stringify(surface)}]
if not surface then error("surface ${surface} is gone") end
local revived, failed = 0, 0
for _, ghost in pairs(surface.find_entities_filtered{type = "entity-ghost", limit = ${batch}}) do
local _, entity = ghost.revive{raise_revive = false}
if entity then revived = revived + 1 else failed = failed + 1 end
end
return {success = true, revived = revived, failed = failed, left = surface.count_entities_filtered{type = "entity-ghost"}}`));
}

export function fulfillCommand({ surface, batch }: { surface: string; batch: number }) {
	return rconCommand(reply(`local surface = game.surfaces[${JSON.stringify(surface)}]
if not surface then error("surface ${surface} is gone") end
local inserted, refused, proxies = 0, 0, 0
for _, proxy in pairs(surface.find_entities_filtered{type = "item-request-proxy", limit = ${batch}}) do
proxies = proxies + 1
local target = proxy.proxy_target
for _, plan in pairs(proxy.insert_plan or {}) do
for _, slot in pairs(plan.items and plan.items.in_inventory or {}) do
local inventory = target and target.valid and target.get_inventory(slot.inventory)
local count = slot.count or 1
if inventory and inventory[slot.stack + 1] and inventory[slot.stack + 1].set_stack{name = plan.id.name, quality = plan.id.quality, count = count} then inserted = inserted + count else refused = refused + count end
end
end
proxy.destroy()
end
return {success = true, proxies = proxies, inserted = inserted, refused = refused, left = surface.count_entities_filtered{type = "item-request-proxy"}}`));
}

export function countCommand({ surface }: { surface: string }) {
	return rconCommand(reply(`local surface = game.surfaces[${JSON.stringify(surface)}]
if not surface then error("surface ${surface} is gone") end
local entities, modules = {}, {}
for _, entity in pairs(surface.find_entities_filtered{force = "player"}) do
entities[entity.name] = (entities[entity.name] or 0) + 1
local inventory = entity.get_module_inventory()
if inventory then for index = 1, #inventory do local stack = inventory[index] if stack.valid_for_read then modules[stack.name] = (modules[stack.name] or 0) + stack.count end end end
end
return {success = true, entities = entities, modules = modules, foundation = surface.count_tiles_filtered{name = "space-platform-foundation"},
ghosts = surface.count_entities_filtered{type = "entity-ghost"}, tileGhosts = surface.count_entities_filtered{type = "tile-ghost"}, proxies = surface.count_entities_filtered{type = "item-request-proxy"}}`));
}

export function compare(expected: BlueprintSummary, built: { entities?: Counts; modules?: Counts; foundation?: number }) {
	const missing: Counts = {};
	const extra: Counts = {};
	for (const [name, count] of Object.entries(expected.entities)) {
		const have = built.entities?.[name] || 0;
		if (have < count) missing[name] = count - have;
	}
	for (const [name, count] of Object.entries(built.entities || {})) {
		const want = expected.entities[name] || 0;
		if (count > want) extra[name] = count - want;
	}
	const modulesMissing: Counts = {};
	for (const [name, count] of Object.entries(expected.requestedItems)) {
		const have = built.modules?.[name] || 0;
		if (have < count) modulesMissing[name] = count - have;
	}
	const expectedFoundation = expected.tiles["space-platform-foundation"] || 0;
	return { missing, extra, modulesMissing, foundationMissing: Math.max(0, expectedFoundation - (built.foundation || 0)) };
}

export function parseReply(text: unknown): Reply {
	const lines = String(text).split(/\r?\n/).map(part => part.trim()).filter(line => line.startsWith("{"));
	for (let index = lines.length - 1; index >= 0; index--) {
		try { return JSON.parse(lines[index]) as Reply; } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
	}
	throw new Error(`the instance replied without JSON: ${String(text).trim().slice(0, 500) || "(empty)"}`);
}

export async function importBlueprint(options: BlueprintImportOptions): Promise<BlueprintImportResult> {
	const { name, planet = DEFAULT_PLANET, batch = DEFAULT_BATCH, now = Date.now, log = () => undefined } = options;
	let description: BlueprintDescription;
	let json: BlueprintJson;
	try {
		const refusal = planetNameError(planet) ?? platformNameError(name);
		if (refusal) throw new Error(refusal);
		json = await decodeBlueprintString(options.text);
		description = describePlatformBlueprint(json);
	} catch (error) {
		return { success: false, error: errorText(error), failedStep: null, report: null };
	}
	const expected = description.summary;
	const report: BlueprintImportReport = {
		blueprint: expected.label, version: expected.version, gameVersion: null, versionLowered: null, platformName: name, planet, chunks: 0,
		platformIndex: null, surface: null, placement: null, entitiesExpected: description.entityCount, entitiesBuilt: null,
		tilesExpected: description.tileCount, foundation: null, revived: 0, reviveBatches: 0, ghostsLeft: null, tileGhostsLeft: null,
		modules: { proxies: 0, inserted: 0, refused: 0 }, fulfillBatches: 0, missing: {}, extra: {}, modulesMissing: {}, foundationMissing: null,
		complete: false, buildMs: null, elapsedMs: {},
	};
	const startedAll = now();
	let step: BlueprintImportStep = "version";
	let stepStarted = now();
	const begin = (next: BlueprintImportStep) => { step = next; stepStarted = now(); };
	const end = () => { report.elapsedMs[step] = now() - stepStarted; };
	const send = async (command: string) => {
		const value = parseReply(await options.send(command));
		if (value.success !== true) throw new Error(`the game refused: ${String(value.error ?? JSON.stringify(value).slice(0, 500))}`);
		return value;
	};
	let uploaded = false;
	try {
		const running = String((await send(versionCommand())).version ?? "");
		if (!/^\d+\.\d+\.\d+$/.test(running)) throw new Error(`the game reported an unreadable version ${JSON.stringify(running)}`);
		report.gameVersion = running;
		const game = running.split(".").map(Number);
		let text = String(options.text).trim();
		if (compareVersions(versionParts(json.blueprint.version), game) > 0) {
			report.versionLowered = { from: expected.version, to: running };
			json.blueprint.version = versionNumber(game);
			text = await encodeBlueprintString(json);
			log(`blueprint version ${expected.version} is newer than the game's ${running}; lowered the version field only`);
		}
		end();
		const parts = chunks(text);
		report.chunks = parts.length;
		begin("upload");
		uploaded = true;
		for (let index = 0; index < parts.length; index++) await send(uploadCommand(index + 1, parts[index]));
		end();
		begin("build");
		const buildStarted = stepStarted;
		const built = await send(buildCommand({ planet, name, expectedChunks: parts.length }));
		const surface = String(built.surface);
		report.platformIndex = Number(built.platformIndex);
		report.surface = surface;
		report.placement = { tilesSet: Number(built.tilesSet), ghostsPlaced: Number(built.ghosts), firstOffset: built.firstOffset as Offset, finalOffset: built.finalOffset as Offset };
		end();
		log(`platform ${report.platformIndex} (${surface}): ${report.placement.tilesSet} tiles set, ${report.placement.ghostsPlaced} ghosts placed`);
		begin("revive");
		let revive: Reply;
		do {
			revive = await send(reviveCommand({ surface, batch }));
			report.reviveBatches++;
			report.revived += Number(revive.revived);
			log(`revived ${report.revived}, ${revive.left} ghosts left`);
		} while (Number(revive.revived) > 0 && Number(revive.left) > 0);
		end();
		begin("fulfill");
		let fill: Reply = { left: 1 };
		while (Number(fill.left) > 0) {
			fill = await send(fulfillCommand({ surface, batch }));
			report.fulfillBatches++;
			for (const key of ["proxies", "inserted", "refused"] as const) report.modules[key] += Number(fill[key]);
			if (Number(fill.proxies) === 0) break;
		}
		end();
		report.buildMs = now() - buildStarted;
		begin("count");
		const counted = await send(countCommand({ surface }));
		end();
		const entities = (counted.entities ?? {}) as Counts;
		report.entitiesBuilt = sum(entities);
		report.foundation = Number(counted.foundation);
		report.ghostsLeft = Number(counted.ghosts);
		report.tileGhostsLeft = Number(counted.tileGhosts);
		Object.assign(report, compare(expected, { entities, modules: (counted.modules ?? {}) as Counts, foundation: report.foundation }));
		report.complete = Object.keys(report.missing).length === 0 && Object.keys(report.modulesMissing).length === 0
			&& report.foundationMissing === 0 && report.ghostsLeft === 0;
		report.elapsedMs.total = now() - startedAll;
		return { success: true, report };
	} catch (error) {
		end();
		report.elapsedMs.total = now() - startedAll;
		return { success: false, error: errorText(error), failedStep: step, report };
	} finally {
		if (uploaded) await send(clearCommand()).catch((error: unknown) => log(`could not clear the upload state: ${errorText(error)}`));
	}
}
