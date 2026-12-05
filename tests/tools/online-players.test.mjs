import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
	EXIT_ONLINE, EXIT_UNKNOWN, PLAYERS_COMMAND, exitCode, formatTable, main, parseArgs, parsePlayersReply, readOnlinePlayers,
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
		ctl: (...args) => {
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

test("arguments: cluster, json and require-empty are accepted once; anything else is refused", () => {
	assert.deepEqual(parseArgs([]), { cluster: "dev", json: false, requireEmpty: false, help: false });
	assert.deepEqual(parseArgs(["--cluster", "vm", "--json", "--require-empty"]), { cluster: "vm", json: true, requireEmpty: true, help: false });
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
	assert.match(table, /vm: 1 player online; 4 of 6 instances unknown/);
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
		if (expected === EXIT_ONLINE) assert.match(io.text.err, /^NOT EMPTY: 1 player online on dev/);
		if (expected === EXIT_UNKNOWN) assert.match(io.text.err, /^UNKNOWN: 1 instance on dev could not be read/);
		if (expected === 0) assert.equal(io.text.err, "");
	}
	assert.equal(exitCode({ online: 2, unknown: 1 }, { requireEmpty: false }), EXIT_UNKNOWN);
});

test("an empty instance list is no evidence: it prints 0 instances listed and fails --require-empty with the unknown code", async () => {
	let io = capture();
	assert.equal(await main(["--require-empty"], { ...io, run: fakeCluster([], {}) }), EXIT_UNKNOWN);
	assert.equal(io.text.out, "dev: 0 instances listed\n");
	assert.equal(io.text.err, "UNKNOWN: dev listed 0 instances, so there is no evidence that nobody is online\n");
	io = capture();
	assert.equal(await main(["--require-empty", "--json"], { ...io, run: fakeCluster("[]", {}) }), EXIT_UNKNOWN);
	assert.deepEqual(JSON.parse(io.text.out), { cluster: "dev", online: 0, unknown: 0, instances: [] });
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
