import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
	classifyImportText, readPlatformBlueprint, decodeBlueprintString, encodeBlueprintString, importBlueprint, versionNumber, versionParts,
	summarize, chunks, compare, uploadCommand, buildCommand, reviveCommand, fulfillCommand, countCommand, CHUNK_CHARS, MAX_BLUEPRINT_JSON_BYTES, MAX_COMMAND_BYTES,
	STORAGE_KEY,
} from "../../docker/seed-data/external_plugins/surface_export/shared/blueprint-import.ts";

const platform = {
	blueprint: {
		label: " Test ship ",
		version: versionNumber([2, 1, 22, 1]),
		entities: [
			{ entity_number: 1, name: "space-platform-hub", position: { x: 0, y: 0 } },
			{ entity_number: 2, name: "beacon", position: { x: 5.5, y: 5.5 }, items: [{ id: { name: "speed-module-3" }, items: { in_inventory: [{ inventory: 1, stack: 0 }, { inventory: 1, stack: 1, count: 1 }] } }] },
			{ entity_number: 3, name: "beacon", position: { x: 9.5, y: 5.5 } },
		],
		tiles: [{ name: "space-platform-foundation", position: { x: 0, y: 0 } }, { name: "space-platform-foundation", position: { x: 1, y: 0 } }],
	},
};

const encode = json => "0" + deflateSync(Buffer.from(JSON.stringify(json), "utf8")).toString("base64");

test("an import file is classified as a plugin export, a platform blueprint, or refused", async () => {
	const exported = await classifyImportText(JSON.stringify({ platform_name: "Ship", entities: [] }));
	assert.equal(exported.kind, "export");
	assert.deepEqual(exported.data, { platform_name: "Ship", entities: [] });

	const found = await classifyImportText(`\n${encode(platform)}\n`);
	assert.equal(found.kind, "blueprint");
	assert.equal(found.text, encode(platform));
	assert.deepEqual({ label: found.blueprint.label, version: found.blueprint.version, entityCount: found.blueprint.entityCount, tileCount: found.blueprint.tileCount },
		{ label: "Test ship", version: "2.1.22.1", entityCount: 3, tileCount: 2 });

	await assert.rejects(classifyImportText(encode({ blueprint_book: { blueprints: [] } })), /blueprint book/);
	await assert.rejects(classifyImportText(encode({ upgrade_planner: {} })), /upgrade planner/);
	await assert.rejects(classifyImportText(encode({ deconstruction_planner: {} })), /deconstruction planner/);
	await assert.rejects(classifyImportText(encode({ blueprint: { ...platform.blueprint, entities: [{ name: "beacon" }] } })), /no space-platform-hub/);
	await assert.rejects(classifyImportText("hello, this is not an import"), /neither a JSON export nor a Factorio blueprint string/);
	await assert.rejects(classifyImportText("0###"), /not a blueprint string/);
	const full = encode(platform);
	await assert.rejects(classifyImportText(full.slice(0, full.length - 9)), /not a blueprint string/);
	await assert.rejects(classifyImportText(full.slice(0, 1 + Math.floor((full.length - 1) / 8) * 4)), /not a blueprint string/);
	await assert.rejects(classifyImportText("0" + deflateSync(Buffer.from("not json")).toString("base64")), /not a blueprint string/);
});

test("a blueprint that becomes too large when it is unpacked is refused, and one at the limit is read", async () => {
	const json = JSON.stringify(platform);
	const padded = bytes => "0" + deflateSync(json + " ".repeat(bytes - Buffer.byteLength(json))).toString("base64");
	assert.equal((await readPlatformBlueprint(padded(MAX_BLUEPRINT_JSON_BYTES))).entityCount, 3);
	const text = padded(MAX_BLUEPRINT_JSON_BYTES + 1);
	assert.ok(text.length < 100_000, "the string itself is small");
	await assert.rejects(classifyImportText(text), error => /too large.*64 MiB/.test(error.message) && !/not a blueprint string/.test(error.message));
	const game = fakeGame();
	assert.equal((await importBlueprint({ text, name: "Ship", send: game.send })).success, false);
	assert.deepEqual(game.commands, []);
});

test("the shared encoder round-trips through the browser decoder and node zlib", async () => {
	const text = await encodeBlueprintString(platform);
	assert.deepEqual(await decodeBlueprintString(text), platform);
	assert.equal((await readPlatformBlueprint(encode(platform))).entityCount, 3);
});

test("the summary counts entities, foundation tiles and requested modules", () => {
	assert.deepEqual(summarize(platform), {
		label: "Test ship", version: "2.1.22.1",
		entities: { "space-platform-hub": 1, beacon: 2 },
		tiles: { "space-platform-foundation": 2 },
		requestedItems: { "speed-module-3": 2 },
	});
});

test("chunks reassemble to the original text and every command stays under the RCON limit", () => {
	const text = encode(platform).repeat(400);
	const parts = chunks(text);
	assert.equal(parts.join(""), text);
	assert.ok(parts.every(part => part.length <= CHUNK_CHARS));
	const commands = [
		uploadCommand(1, "A".repeat(CHUNK_CHARS)), uploadCommand(99, "A".repeat(CHUNK_CHARS)),
		buildCommand({ planet: "nauvis", name: "A long platform name used for a size check (import)", expectedChunks: 999 }),
		reviveCommand({ surface: "platform-9999", batch: 5000 }), fulfillCommand({ surface: "platform-9999", batch: 5000 }), countCommand({ surface: "platform-9999" }),
	];
	for (const command of commands) {
		assert.ok(command.startsWith("/sc "));
		assert.ok(Buffer.byteLength(command) <= MAX_COMMAND_BYTES, `${Buffer.byteLength(command)} bytes`);
	}
});

test("uploads accept only base64 so a chunk cannot break out of its Lua string", () => {
	assert.throws(() => uploadCommand(1, `abc" error("x") --`), /base64/);
});

test("the comparison reports missing and extra entities, missing modules and missing foundation", () => {
	const expected = summarize(platform);
	assert.deepEqual(compare(expected, { entities: { "space-platform-hub": 1, beacon: 2 }, modules: { "speed-module-3": 2 }, foundation: 2 }),
		{ missing: {}, extra: {}, modulesMissing: {}, foundationMissing: 0 });
	assert.deepEqual(compare(expected, { entities: { "space-platform-hub": 1, beacon: 1, pipe: 3 }, modules: {}, foundation: 1 }),
		{ missing: { beacon: 1 }, extra: { pipe: 3 }, modulesMissing: { "speed-module-3": 2 }, foundationMissing: 1 });
});

const kindOf = command => command.includes("script.active_mods.base") ? "version" : command.includes(`storage.${STORAGE_KEY}[`) ? "upload"
	: command.includes("build_blueprint") ? "build" : command.includes("ghost.revive") ? "revive" : command.includes("item-request-proxy\", limit") ? "fulfill"
		: command.includes("get_module_inventory") ? "count" : command.includes(`storage.${STORAGE_KEY} = nil`) ? "clear" : "unknown";

function fakeGame({ gameVersion = "2.1.25", ghosts = 3200, unrevivable = 0, proxies = 2, built = {}, failOn = null, batch = 1500 } = {}) {
	const commands = [];
	let ghostsLeft = ghosts;
	let proxiesLeft = proxies;
	let storageParts = null;
	const send = async command => {
		commands.push(command);
		const kind = kindOf(command);
		if (failOn === kind) return JSON.stringify({ success: false, error: `${kind} failed in the game` });
		if (kind === "version") return JSON.stringify({ success: true, version: gameVersion });
		if (kind === "upload") { storageParts = (storageParts || 0) + 1; return JSON.stringify({ success: true, chunk: storageParts }); }
		if (kind === "build") return JSON.stringify({ success: true, platformIndex: 7, surface: "platform-7", tilesSet: 2, ghosts, firstOffset: { x: 0, y: 0 }, finalOffset: { x: 0, y: 0 } });
		if (kind === "revive") {
			const revivable = Math.max(0, ghostsLeft - unrevivable);
			const revived = Math.min(batch, revivable);
			ghostsLeft -= revived;
			return JSON.stringify({ success: true, revived, failed: revived === 0 ? Math.min(batch, ghostsLeft) : 0, left: ghostsLeft });
		}
		if (kind === "fulfill") {
			const handled = Math.min(batch, proxiesLeft);
			proxiesLeft -= handled;
			return `log line\n${JSON.stringify({ success: true, proxies: handled, inserted: handled * 2, refused: 0, left: proxiesLeft })}`;
		}
		if (kind === "count") return JSON.stringify({ success: true, entities: { "space-platform-hub": 1, beacon: 2 }, modules: { "speed-module-3": 2 }, foundation: 2, ghosts: ghostsLeft, tileGhosts: 0, proxies: 0, ...built });
		if (kind === "clear") return JSON.stringify({ success: true });
		throw new Error(`unexpected command ${command.slice(0, 80)}`);
	};
	return { send, commands, kinds: () => commands.map(kindOf) };
}

const bigPlatform = () => {
	const json = structuredClone(platform);
	for (let index = 0; index < 3000; index++) json.blueprint.entities.push({ entity_number: 10 + index, name: "pipe", position: { x: index % 97, y: Math.floor(index / 97) + 20.5 } });
	return json;
};

test("the procedure uploads in chunks, revives in batches until no ghosts are left and reports the comparison", async () => {
	const json = bigPlatform();
	const text = encode(json);
	const game = fakeGame({ ghosts: 3002, built: { entities: { "space-platform-hub": 1, beacon: 2, pipe: 3000 } } });
	let clock = 0;
	const result = await importBlueprint({ text, name: "Test ship", planet: "nauvis", batch: 1500, send: game.send, now: () => (clock += 5) });
	assert.equal(result.success, true, result.error);
	const kinds = game.kinds();
	const lowered = await encodeBlueprintString({ blueprint: { ...json.blueprint, version: versionNumber([2, 1, 25]) } });
	assert.equal(kinds.filter(kind => kind === "upload").length, Math.ceil(lowered.length / CHUNK_CHARS));
	assert.equal(result.report.chunks, Math.ceil(lowered.length / CHUNK_CHARS));
	assert.equal(kinds.filter(kind => kind === "revive").length, 3);
	assert.equal(result.report.reviveBatches, 3);
	assert.equal(result.report.revived, 3002);
	assert.equal(kinds.filter(kind => kind === "fulfill").length, 1);
	assert.deepEqual(result.report.modules, { proxies: 2, inserted: 4, refused: 0 });
	assert.deepEqual(kinds.slice(-2), ["count", "clear"]);
	assert.equal(result.report.versionLowered, null);
	assert.equal(result.report.entitiesExpected, 3003);
	assert.equal(result.report.entitiesBuilt, 3003);
	assert.equal(result.report.complete, true);
	assert.deepEqual(Object.keys(result.report.elapsedMs).sort(), ["build", "count", "fulfill", "revive", "total", "upload", "version"]);
	assert.ok(game.commands.every(command => command.length <= 3900));
});

test("a blueprint from a newer game is lowered to the running version, as the tool does", async () => {
	const game = fakeGame({ gameVersion: "2.1.20", ghosts: 2 });
	const result = await importBlueprint({ text: encode(platform), name: "Ship", send: game.send });
	assert.equal(result.success, true, result.error);
	assert.deepEqual(result.report.versionLowered, { from: "2.1.22.1", to: "2.1.20" });
	const uploaded = game.commands.filter(command => command.includes(`storage.${STORAGE_KEY}[`)).map(command => /= "([A-Za-z0-9+/=]*)"/.exec(command)[1]).join("");
	assert.deepEqual(versionParts((await decodeBlueprintString(uploaded)).blueprint.version), [2, 1, 20, 0]);
});

test("a refused or unreadable game version stops the run before anything is uploaded", async () => {
	for (const options of [{ failOn: "version" }, { gameVersion: "unknown" }]) {
		const game = fakeGame(options);
		const result = await importBlueprint({ text: encode(platform), name: "Ship", send: game.send });
		assert.equal(result.success, false);
		assert.equal(result.failedStep, "version");
		assert.match(result.error, /the game refused|unreadable version/);
		assert.deepEqual(game.kinds(), ["version"]);
	}
});

test("a build error stops the run, clears the upload and reports the failed step", async () => {
	const game = fakeGame({ failOn: "build" });
	const result = await importBlueprint({ text: encode(platform), name: "Ship", send: game.send });
	assert.equal(result.success, false);
	assert.equal(result.failedStep, "build");
	assert.match(result.error, /build failed in the game/);
	assert.deepEqual(game.kinds(), ["version", "upload", "build", "clear"]);
	assert.equal(result.report.platformIndex, null);
	assert.equal(typeof result.report.elapsedMs.upload, "number");
});

test("ghosts that cannot be revived end the revive loop and leave the report incomplete", async () => {
	const game = fakeGame({ ghosts: 5, unrevivable: 2, built: { ghosts: 2 } });
	const result = await importBlueprint({ text: encode(platform), name: "Ship", send: game.send });
	assert.equal(result.success, true, result.error);
	assert.equal(result.report.reviveBatches, 2);
	assert.equal(result.report.ghostsLeft, 2);
	assert.equal(result.report.complete, false);
});

test("an invalid string, planet or platform name is refused before the game is asked", async () => {
	const game = fakeGame();
	assert.equal((await importBlueprint({ text: "0abc", name: "Ship", send: game.send })).success, false);
	assert.equal(game.commands.length, 0);
	const planet = await importBlueprint({ text: encode(platform), name: "Ship", planet: "nauvis\") error(\"x", send: game.send });
	assert.match(planet.error, /planet prototype name/);
	const name = await importBlueprint({ text: encode(platform), name: "Ship\u0007", send: game.send });
	assert.match(name.error, /control characters/);
	assert.equal(game.commands.length, 0);
});
