import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
	EXIT_BUSY, EXIT_ONLINE, EXIT_UNKNOWN, IDLE_COMMAND, PLAYERS_COMMAND, exitCode, formatTable, main, parseArgs, parsePlayersReply, readOnlinePlayers,
} from "../../tools/clusterio/online-players.mjs";

const require = createRequire(import.meta.url);
const luaparse = require("../../docker/seed-data/external_plugins/surface_export/scripts/vendor/luaparse.cjs");

function capture() {
	const text = { out: "", err: "" };
	return { text, out: { write: s => { text.out += s; } }, err: { write: s => { text.err += s; } } };
}

const row = (name, id, status) => ({ name, id, assignedHost: 7, status, factorioVersion: "2.1.25" });
const reply = (players, paused = false) => JSON.stringify({ count: players.length, players: players.length ? players : {}, paused, tick: 1234 });

function fakeCluster(instances, replies, calls = []) {
	return async (cluster, fn) => fn({
		ctlAsync: async (...args) => {
			calls.push([cluster, ...args]);
			if (args[0] === "instance" && args[1] === "list") {
				if (instances instanceof Error) throw instances;
				return typeof instances === "string" ? instances : JSON.stringify(instances);
			}
			const answer = replies[args[2]];
			if (answer instanceof Error) throw answer;
			return answer;
		},
	});
}

test("arguments: cluster, json, require-empty and require-idle are accepted once; anything else is refused", () => {
	assert.deepEqual(parseArgs([]), { cluster: "dev", json: false, requireEmpty: false, requireIdle: false, help: false });
	assert.deepEqual(parseArgs(["--cluster", "vm", "--json", "--require-empty", "--require-idle"]), { cluster: "vm", json: true, requireEmpty: true, requireIdle: true, help: false });
	assert.equal(parseArgs(["--cluster=vm"]).cluster, "vm");
	assert.equal(parseArgs(["-h"]).help, true);
	for (const argv of [["--cluster"], ["--cluster="], ["--cluster", "--json"], ["--cluster", "a", "--cluster", "b"], ["--write"],
		["instance", "send-rcon", "1", "/sc game.print(1)"], ["--lua", "game.print(1)"]]) {
		assert.throws(() => parseArgs(argv), Error, argv.join(" "));
	}
});

test("the only command sent to a game is one fixed Lua 5.2 line that reads connected players and the pause flag", async () => {
	assert.match(PLAYERS_COMMAND, /^\/sc /);
	assert.ok(!PLAYERS_COMMAND.includes("\n"));
	luaparse.parse(PLAYERS_COMMAND.slice("/sc ".length), { luaVersion: "5.2" });
	assert.ok(PLAYERS_COMMAND.includes("game.connected_players") && PLAYERS_COMMAND.includes("game.tick_paused"));
	assert.ok(!/(game|storage)[\w.[\]]*\s*=(?!=)/.test(PLAYERS_COMMAND), "the command assigns nothing in the game or storage");
	const sent = [];
	for (const argv of [[], ["--json"], ["--require-empty"], ["--cluster", "vm", "--json", "--require-empty"]]) {
		const calls = [];
		await main(argv, { ...capture(), run: fakeCluster([row("Dev One", 11, "running")], { 11: reply([]) }, calls) });
		sent.push(...calls.filter(call => call[2] === "send-rcon").map(call => call.slice(1)));
	}
	assert.equal(sent.length, 4);
	for (const call of sent) assert.deepEqual(call, ["instance", "send-rcon", "11", PLAYERS_COMMAND]);
});

test("a reply counts only when the count, names and pause flag agree; an empty Lua table is no players", () => {
	assert.deepEqual(parsePlayersReply(reply([])), { players: [], tickPaused: false, tick: 1234 });
	assert.deepEqual(parsePlayersReply(`notice\n${reply(["alice", "bob"], true)}\n`), { players: ["alice", "bob"], tickPaused: true, tick: 1234 });
	for (const text of ["", "Cannot execute command. Error: boom", "[]", "{not json",
		JSON.stringify({ count: 1, players: {}, paused: false }), JSON.stringify({ count: 0, players: [], paused: "no" }),
		JSON.stringify({ count: 0, players: { a: 1 }, paused: false }), JSON.stringify({ success: false, error: "x" }),
		JSON.stringify({ count: 1, players: [5], paused: false }), JSON.stringify({ players: [], paused: false })]) {
		assert.throws(() => parsePlayersReply(text), /replied without JSON|unexpected shape/, text);
	}
});

test("stopped instances are empty; running instances are read; a failed reply or any other status is unknown, never empty", async () => {
	const calls = [];
	const summary = await readOnlinePlayers("vm", { run: fakeCluster([
		row("Alpha", 1, "running"), row("Beta", 2, "stopped"), row("Gamma", 3, "running"), row("Delta", 4, "starting"),
		row("Epsilon", 5, "running"), row("Zeta", 6, "unassigned"),
	], { 1: reply(["alice"], true), 3: new Error("Error: RCON connection lost"), 5: "Cannot execute command. Error: boom" }, calls) });
	assert.deepEqual(calls.map(call => call.slice(0, 4)), [["vm", "instance", "list", "--output"],
		["vm", "instance", "send-rcon", "1"], ["vm", "instance", "send-rcon", "3"], ["vm", "instance", "send-rcon", "5"]]);
	const byName = Object.fromEntries(summary.instances.map(entry => [entry.name, entry]));
	assert.equal(summary.online, 1);
	assert.equal(summary.unknown, 4);
	assert.deepEqual([byName.Alpha.state, byName.Alpha.players, byName.Alpha.tickPaused], ["read", ["alice"], true]);
	assert.deepEqual([byName.Beta.state, byName.Beta.players], ["stopped", []]);
	for (const name of ["Gamma", "Delta", "Epsilon", "Zeta"]) assert.equal(byName[name].state, "unknown", name);
	assert.equal(byName.Gamma.players, null, "an RCON failure is not an empty list");
	assert.match(byName.Gamma.reason, /query failed: Error: RCON connection lost/);
	assert.match(byName.Delta.reason, /instance status is starting/);
	assert.match(byName.Epsilon.reason, /replied without JSON/);
	assert.match(byName.Zeta.reason, /instance status is unassigned/);
	const table = formatTable(summary);
	assert.match(table, /^instance\s+id\s+status\s+paused\s+players$/m);
	assert.match(table, /^Alpha\s+1\s+running\s+yes\s+alice$/m);
	assert.match(table, /^Beta\s+2\s+stopped\s+-\s+none \(stopped\)$/m);
	assert.match(table, /^Gamma\s+3\s+running\s+\?\s+UNKNOWN: query failed/m);
	assert.equal(table.trimEnd().split("\n").at(-1), "vm: 1 player online; 4 of 6 instances unknown. Alpha: alice online; "
		+ "Gamma: UNKNOWN, query failed: Error: RCON connection lost; Delta: UNKNOWN, instance status is starting; "
		+ "Epsilon: UNKNOWN, query failed: the instance replied without JSON: Cannot execute command. Error: boom; Zeta: UNKNOWN, instance status is unassigned");
});

test("exit codes: 0 when known, 3 for anyone online with --require-empty (over unknown), 4 for unknown, with or without --require-empty", async () => {
	const cases = [
		[[row("A", 1, "running"), row("B", 2, "stopped")], { 1: reply([]) }, [], 0],
		[[row("A", 1, "running"), row("B", 2, "stopped")], { 1: reply([]) }, ["--require-empty"], 0],
		[[row("A", 1, "running")], { 1: reply(["alice"]) }, [], 0],
		[[row("A", 1, "running")], { 1: reply(["alice"]) }, ["--require-empty"], EXIT_ONLINE],
		[[row("A", 1, "running"), row("B", 2, "running")], { 1: reply(["alice"]), 2: new Error("timeout") }, ["--require-empty"], EXIT_ONLINE],
		[[row("A", 1, "running"), row("B", 2, "running")], { 1: reply([]), 2: new Error("timeout") }, ["--require-empty"], EXIT_UNKNOWN],
		[[row("A", 1, "running"), row("B", 2, "running")], { 1: reply([]), 2: new Error("timeout") }, [], EXIT_UNKNOWN],
		[[row("A", 1, "stopping")], {}, ["--require-empty"], EXIT_UNKNOWN],
	];
	for (const [instances, replies, argv, expected] of cases) {
		const io = capture();
		assert.equal(await main(argv, { ...io, run: fakeCluster(instances, replies) }), expected, JSON.stringify([instances, argv]));
		if (expected === EXIT_ONLINE) assert.match(io.text.err, /^NOT EMPTY: dev: 1 player online; .* A: alice online/);
		if (expected === EXIT_UNKNOWN) assert.match(io.text.err, /^UNKNOWN: dev: 0 players online; 1 of \d instances? unknown\. [AB]: UNKNOWN, (?:query failed: timeout|instance status is stopping)$/m);
		if (expected === 0) assert.equal(io.text.err, "");
	}
	assert.equal(exitCode({ online: 2, unknown: 1 }, { requireEmpty: false }), EXIT_UNKNOWN);
});

test("an empty instance list is no evidence: it prints 0 instances listed and fails --require-empty with the unknown code", async () => {
	let io = capture();
	assert.equal(await main(["--require-empty"], { ...io, run: fakeCluster([], {}) }), EXIT_UNKNOWN);
	assert.equal(io.text.out, "dev: 0 instances listed, so there is no evidence that nobody is online\n");
	assert.equal(io.text.err, `UNKNOWN: ${io.text.out}`);
	io = capture();
	assert.equal(await main(["--require-empty", "--json"], { ...io, run: fakeCluster("[]", {}) }), EXIT_UNKNOWN);
	assert.deepEqual(JSON.parse(io.text.out), { cluster: "dev", online: 0, unknown: 0, verdict: "dev: 0 instances listed, so there is no evidence that nobody is online", instances: [] });
	io = capture();
	assert.equal(await main([], { ...io, run: fakeCluster([], {}) }), 0, "without the gate an empty list is only reported");
	assert.equal(io.text.out, "dev: 0 instances listed\n");
	assert.equal(io.text.err, "");
});

test("--json prints the summary; an unreadable instance list exits 1 and is never reported as empty", async () => {
	let io = capture();
	assert.equal(await main(["--json", "--cluster", "vm"], { ...io, run: fakeCluster([row("A", 1, "running")], { 1: reply(["alice", "bob"]) }) }), 0);
	const printed = JSON.parse(io.text.out);
	assert.equal(printed.cluster, "vm");
	assert.equal(printed.online, 2);
	assert.deepEqual(printed.instances[0], { name: "A", id: 1, status: "running", state: "read", players: ["alice", "bob"], tickPaused: false, tick: 1234 });
	for (const failure of [new Error("docker: no such container"), "error: not connected", "Error: Connection refused\n"]) {
		io = capture();
		assert.equal(await main(["--require-empty"], { ...io, run: fakeCluster(failure, {}) }), 1);
		assert.equal(io.text.out, "");
		assert.match(io.text.err, /the instance list could not be read, so nobody is known to be offline/);
	}
	io = capture();
	assert.equal(await main(["--require-empty"], { ...io, run: async () => { throw new Error("No cluster \"x\" in remote-clusters.local.json"); } }), 1);
	assert.match(io.text.err, /No cluster "x"/);
});

test("usage errors exit 2 and help exits 0 without reaching the cluster", async () => {
	let reached = 0;
	const run = async () => { reached += 1; };
	for (const argv of [["--bogus"], ["--cluster"]]) {
		const io = capture();
		assert.equal(await main(argv, { ...io, run }), 2);
		assert.match(io.text.err, /^usage:/);
	}
	const io = capture();
	assert.equal(await main(["--help"], { ...io, run }), 0);
	assert.match(io.text.out, /^usage:/);
	assert.equal(reached, 0);
});

const NO_WORK = { locked_platforms: 0, async_jobs: 0, import_sessions: 0, destination_holds: 0, latch_rearm_jobs: 0, surface_export_pending_arrivals: 0 };
const SHIP = { force: "player", index: 3, name: "Raven", surface: "platform-3", entities: 552, foundation: 1200, location: "nauvis", paused: false, hub: true };
const idleReply = (extra = {}) => JSON.stringify({ count: 0, players: {}, paused: false, tick: 9, version: "0.13.0-beta.3", work: NO_WORK, locks: {}, ships: [SHIP], ...extra });

test("the idle check is one fixed Lua line under the RCON limit that only reads", async () => {
	assert.ok(Buffer.byteLength(IDLE_COMMAND) < 3900);
	assert.ok(!/[\r\n]/.test(IDLE_COMMAND));
	const tree = luaparse.parse(IDLE_COMMAND.slice("/sc ".length), { luaVersion: "5.2", comments: true });
	assert.deepEqual(tree.comments, [], "a comment would remove the rest of the line");
	const written = new Set(), called = new Set();
	const path = node => node.type === "Identifier" ? node.name : node.base ? `${path(node.base)}.${node.identifier?.name ?? "[]"}` : node.type;
	const visit = node => {
		if (!node || typeof node !== "object") return;
		if (node.type === "AssignmentStatement") for (const target of node.variables) written.add(path(target).split(".")[0]);
		if (node.type === "CallExpression" || node.type === "StringCallExpression" || node.type === "TableCallExpression") called.add(path(node.base));
		for (const value of Object.values(node)) visit(value);
	};
	visit(tree.body);
	assert.deepEqual([...written].sort(), ["entries", "names", "open", "reply"], "only the reply's own tables are written");
	assert.deepEqual([...called].sort(), ["error", "helpers.table_to_json", "pairs", "pcall", "rcon.print", "remote.call",
		"surface.count_entities_filtered", "surface.count_tiles_filtered", "table_size", "tostring", "type"]);
	const calls = [];
	assert.equal(await main(["--require-idle"], { ...capture(), run: fakeCluster([row("A", 1, "running"), row("B", 2, "running")], { 1: idleReply(), 2: idleReply() }, calls) }), 0);
	assert.deepEqual(calls.slice(1).map(call => call.slice(1)), [1, 2].map(id => ["instance", "send-rcon", String(id), IDLE_COMMAND]), "one command for each running instance");
});

test("--require-idle: the exit code and the last line follow from what was read, and nothing unread counts as idle", async () => {
	const without = key => { const { [key]: _, ...rest } = NO_WORK; return idleReply({ work: rest }); };
	const cases = [
		["idle", idleReply(), 0, /IDLE: every instance was read and none has unfinished work$/],
		["ordered ship without a surface", idleReply({ ships: [{ force: "player", index: 4, name: "New", paused: false, hub: false }] }), 0, /IDLE: every/],
		["no ships", idleReply({ ships: {} }), 0, /IDLE: every/],
		["locked ship", idleReply({ work: { ...NO_WORK, locked_platforms: 1 }, locks: ["Raven"] }), EXIT_BUSY, /1 busy\. NOT IDLE\. B: 1 locked ship \(Raven\)$/],
		["running jobs", idleReply({ work: { ...NO_WORK, async_jobs: 2 } }), EXIT_BUSY, /B: 2 running export or import jobs$/],
		["upload", idleReply({ work: { ...NO_WORK, import_sessions: 1 } }), EXIT_BUSY, /B: 1 unfinished import upload$/],
		["hold", idleReply({ work: { ...NO_WORK, destination_holds: 1 } }), EXIT_BUSY, /B: 1 destination hold$/],
		["latch job", idleReply({ work: { ...NO_WORK, latch_rearm_jobs: 1 } }), EXIT_BUSY, /B: 1 latch re-arm job$/],
		["pending arrival", idleReply({ work: { ...NO_WORK, surface_export_pending_arrivals: 1 } }), EXIT_BUSY, /B: 1 pending arrival$/],
		["player", idleReply({ count: 1, players: ["alice"], work: { ...NO_WORK, async_jobs: 1 } }), EXIT_ONLINE, /B: alice online, 1 running export or import job$/],
		["missing plugin", JSON.stringify({ count: 0, players: {}, paused: false, tick: 9, problem: "the surface_export plugin is not loaded in this game" }), EXIT_UNKNOWN, /B: UNKNOWN, the surface_export plugin is not loaded in this game$/],
		["no version", idleReply({ version: undefined }), EXIT_UNKNOWN, /B: UNKNOWN, the plugin reported no version$/],
		...Object.keys(NO_WORK).map(key => [`no ${key}`, without(key), EXIT_UNKNOWN, new RegExp(`B: UNKNOWN, could not read storage\\.${key}$`)]),
		["negative count", idleReply({ work: { ...NO_WORK, async_jobs: -1 } }), EXIT_UNKNOWN, /could not read storage\.async_jobs$/],
		["busy and unread", idleReply({ work: { async_jobs: 1, import_sessions: 0, destination_holds: 0, latch_rearm_jobs: 0, surface_export_pending_arrivals: 0 } }), EXIT_BUSY, /B: 1 running export or import job, UNKNOWN, could not read storage\.locked_platforms$/],
		["no ship list", idleReply({ ships: undefined }), EXIT_UNKNOWN, /B: UNKNOWN, could not read the ships$/],
		["ship without a count", idleReply({ ships: [{ ...SHIP, entities: undefined }] }), EXIT_UNKNOWN, /B: UNKNOWN, could not read the ships$/],
		["only players in the reply", reply([]), EXIT_UNKNOWN, /B: UNKNOWN, the plugin reported no version$/],
	];
	for (const [name, answer, code, last] of cases) {
		const run = fakeCluster([row("A", 1, "running"), row("B", 2, "running")], { 1: idleReply(), 2: answer });
		const text = capture();
		assert.equal(await main(["--require-idle"], { ...text, run }), code, name);
		const line = text.text.out.trimEnd().split("\n").at(-1);
		assert.match(line, last, name);
		assert.ok(!line.includes("A: "), "an idle instance is not named as being in the way");
		assert.equal(text.text.err.endsWith(`: ${line}\n`), code !== 0, name);
		const json = capture();
		assert.equal(await main(["--require-idle", "--json"], { ...json, run }), code, name);
		assert.equal(JSON.parse(json.text.out).verdict, line, "--json carries the same verdict");
	}
	for (const [status, reason] of [["stopped", "the instance is stopped, so its ships and jobs could not be read"], ["starting", "instance status is starting"]]) {
		const text = capture();
		assert.equal(await main(["--require-idle"], { ...text, run: fakeCluster([row("A", 1, "running"), row("B", 2, status)], { 1: idleReply() }) }), EXIT_UNKNOWN);
		assert.ok(text.text.out.endsWith(`NOT IDLE. B: UNKNOWN, ${reason}\n`), text.text.out);
	}
	assert.equal(await main(["--require-idle"], { ...capture(), run: fakeCluster([], {}) }), EXIT_UNKNOWN);
});

test("--require-idle shows the plugin version and every ship, also in JSON", async () => {
	const ordered = { force: "player", index: 4, name: "New", paused: false, hub: false };
	const run = fakeCluster([row("A", 1, "running")], { 1: idleReply({ ships: [SHIP, ordered, { ...SHIP, index: 5, name: "Moving", location: undefined, paused: true }] }) });
	const table = capture();
	await main(["--require-idle"], { ...table, run });
	assert.match(table.text.out, /^A +1 +running +no +none +0\.13\.0-beta\.3 +none$/m);
	assert.match(table.text.out, /^A +player +3 +Raven +platform-3 +552 +1200 +nauvis +no +yes$/m);
	assert.match(table.text.out, /^A +player +4 +New +none \(not built yet\) +- +- +- +no +no$/m);
	assert.match(table.text.out, /^A +player +5 +Moving +platform-3 +552 +1200 +in transit +yes +yes$/m);
	const json = capture();
	await main(["--require-idle", "--json"], { ...json, run });
	const { busy, instances: [instance] } = JSON.parse(json.text.out);
	assert.equal(busy, 0);
	assert.equal(instance.version, "0.13.0-beta.3");
	assert.deepEqual(instance.work, { lockedShips: 0, jobs: 0, uploads: 0, holds: 0, latchJobs: 0, pendingArrivals: 0 });
	assert.deepEqual(instance.ships[0], SHIP);
	assert.deepEqual(instance.ships[1], { ...ordered, surface: null, entities: null, foundation: null, location: null });
});

test("the idle Lua counts tables the plugin creates on first use as none, and never a missing plugin or async_jobs", async t => {
	const binary = process.env.SE_TEST_LUA;
	if (!binary) return t.skip("set SE_TEST_LUA (CI runs this on Lua 5.2)");
	const world = (storage, loaded = true) => `
local function json(v)
if type(v) == "table" then local parts = {} if #v > 0 then for _, x in ipairs(v) do parts[#parts + 1] = json(x) end return "[" .. table.concat(parts, ",") .. "]" end
for k, x in pairs(v) do parts[#parts + 1] = string.format("%q", k) .. ":" .. json(x) end return "{" .. table.concat(parts, ",") .. "}" end
return type(v) == "string" and string.format("%q", v) or tostring(v) end
table_size = function(v) local n = 0 for _ in pairs(v) do n = n + 1 end return n end
helpers, rcon = {table_to_json = json}, {print = print}
remote = {interfaces = {${loaded ? "surface_export = {get_module_version = true}" : ""}}, call = function() return "0.13.0-beta.4" end}
storage = ${storage}
local surface = {name = "platform-3", count_entities_filtered = function() return 552 end, count_tiles_filtered = function(f) return f.name == "space-platform-foundation" and 1200 or 0 end}
game = {tick = 9, tick_paused = false, connected_players = {}, forces = {player = {name = "player", platforms = {
[3] = {index = 3, name = "Raven", paused = false, surface = surface, hub = {valid = true}, space_location = {name = "nauvis"}}, [4] = {index = 4, name = "New", paused = false}}}}} `;
	const ask = async (...game) => {
		const lua = spawnSync(binary, ["-e", world(...game) + IDLE_COMMAND.slice("/sc ".length)], { encoding: "utf8", timeout: 10_000 });
		assert.equal(lua.status, 0, lua.stderr);
		const io = capture();
		const code = await main(["--require-idle", "--json"], { ...io, run: fakeCluster([row("A", 1, "running")], { 1: lua.stdout }) });
		return { code, ...JSON.parse(io.text.out) };
	};
	const idle = await ask("{async_jobs = {}}");
	assert.equal(idle.code, 0, idle.verdict);
	assert.deepEqual(idle.instances[0].ships.map(({ name, surface, entities, foundation, hub }) => [name, surface, entities, foundation, hub]),
		[["Raven", "platform-3", 552, 1200, true], ["New", null, null, null, false]]);
	const busy = await ask('{async_jobs = {a = {}}, locked_platforms = {[3] = {platform_name = "Raven"}}, destination_holds = {x = {}}}');
	assert.equal(busy.code, EXIT_BUSY);
	assert.match(busy.verdict, /A: 1 locked ship \(Raven\), 1 running export or import job, 1 destination hold$/);
	const uploads = (...states) => ask(`{async_jobs = {}, import_sessions = {version = 1, records = {${states.map((state, index) => `["e:${index}"] = {state = "${state}"}`).join(", ")}}}}`);
	const receiving = await uploads("receiving", "accepted", "admitting", "aborted");
	assert.equal(receiving.code, EXIT_BUSY);
	assert.match(receiving.verdict, /A: 2 unfinished import uploads$/);
	assert.equal((await uploads("accepted", "rejected", "aborted")).code, 0, "a finished upload stays as a receipt");
	assert.equal((await ask("{async_jobs = {}, import_sessions = {version = 9}}")).code, EXIT_UNKNOWN);
	assert.match((await ask("{}")).verdict, /A: UNKNOWN, could not read storage\.async_jobs$/);
	assert.match((await ask("{async_jobs = {}, locked_platforms = false}")).verdict, /A: UNKNOWN, could not read storage\.locked_platforms$/);
	assert.match((await ask("{async_jobs = {}}", false)).verdict, /A: UNKNOWN, the surface_export plugin is not loaded in this game$/);
});
