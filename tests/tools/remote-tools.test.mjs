import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { parseInstanceList, readRemoteCluster, remoteScript, withCluster } from "../../tools/shared/remote-cluster.mjs";
import { execFileAsync } from "../../tools/shared/cluster-transport.mjs";
import { isReadOnly, main as ctlMain } from "../../tools/clusterio/ctl.mjs";
import { diffSnapshots, snapshotLua, takeSnapshot } from "../../tools/surface-export/player-state.mjs";

const TOKEN = "secret-token-value";
function sink() { const parts = []; return { write: text => parts.push(text), text: () => parts.join("") }; }

test("remote cluster config reads a token file and names the missing file without leaking values", () => {
	const files = { "clusters.json": JSON.stringify({ vm: { url: "https://vm.example/", tokenFile: "token.txt" } }), "token.txt": `${TOKEN}\n` };
	const options = { file: "clusters.json", read: name => files[name], exists: name => name in files };
	assert.deepEqual(readRemoteCluster("vm", options), { url: "https://vm.example/", token: TOKEN });
	assert.throws(() => readRemoteCluster("vm", { ...options, exists: () => false }), /is missing/);
	assert.throws(() => readRemoteCluster("other", options), /No cluster "other".*Known: vm/);
	const noToken = { ...options, read: () => JSON.stringify({ vm: { url: "https://vm.example/" } }) };
	assert.throws(() => readRemoteCluster("vm", noToken), /needs a "token", "tokenFile" or "controlConfig"/);
	const control = { "c.json": JSON.stringify({ vm: { url: "https://vm.example/", controlConfig: "control.json" } }),
		"control.json": "﻿" + JSON.stringify({ "control.controller_url": "http://internal:8080/", "control.controller_token": TOKEN }) };
	assert.deepEqual(readRemoteCluster("vm", { file: "c.json", read: name => control[name], exists: name => name in control }),
		{ url: "https://vm.example/", token: TOKEN }, "a copied control config supplies the token, even with a byte-order mark");
	const ctl = { ...control, "control.json": JSON.stringify({ "ctl.controller_url": "http://internal:8080/", "ctl.controller_token": TOKEN }) };
	assert.deepEqual(readRemoteCluster("vm", { file: "c.json", read: name => ctl[name], exists: name => name in ctl }),
		{ url: "https://vm.example/", token: TOKEN }, "a Clusterio 2.0 ctl config supplies the token under its renamed key");
});

test("a remote call writes, uses and removes its private config inside one container shell, with the token only on stdin", async () => {
	const calls = [];
	const exec = (program, args, options) => { calls.push({ program, args, options }); return "name | status\nfact1 | running\n"; };
	const read = () => JSON.stringify({ vm: { url: "https://vm.example/", token: TOKEN } });
	for (const method of ["ctl", "ctlAsync"]) {
		calls.length = 0;
		const output = await withCluster("vm", transport => transport[method]("instance", "list"), { exec, execAsync: async (...args) => exec(...args), controller: "local-controller", read, requestTimeoutMs: 60_000, readTimeoutMs: 60_000 });
		assert.match(output, /fact1/);
		assert.equal(calls.length, 1, "no separate write or cleanup call can be skipped by an interrupt");
		const [call] = calls;
		assert.deepEqual(call.args.slice(0, 5), ["exec", "-i", "local-controller", "sh", "-c"]);
		assert.equal(call.args[5], remoteScript(65), "the shell gives up just after the docker client did");
		assert.match(call.args[5], /umask 077; f=\$\(mktemp\) \|\| exit 1; trap 'rm -f "\$f"' EXIT INT TERM HUP;/);
		assert.deepEqual(call.args.slice(6), ["sh", "instance", "list"]);
		assert.match(call.options.input, new RegExp(TOKEN));
		assert.equal(call.options.stdio[0], "pipe", "the transport's ignored stdin must not swallow the config");
		assert.ok(!call.args.join(" ").includes(TOKEN), "the token never appears in a command line");
	}
	const echoed = await execFileAsync(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { encoding: "utf8", input: TOKEN });
	assert.equal(echoed, TOKEN, "the parallel call really hands its input to the child");
	const devCalls = [];
	await withCluster("dev", transport => transport.ctl("instance", "list"), { exec: (p, a) => { devCalls.push(a); return ""; } });
	assert.ok(devCalls[0].includes("/clusterio/tokens/config-control.json"), "the development cluster keeps its own config");
});

const shell = spawnSync("sh", ["-c", "command -v timeout mktemp"], { stdio: "ignore" }).status === 0;
test("a clusterioctl that never answers does not keep the private config in the container", { skip: shell ? false : "sh, timeout and mktemp are not on the PATH" }, t => {
	const dir = mkdtempSync(join(tmpdir(), "sx-remote-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const [bin, temporary] = ["bin", "tmp"].map(name => join(dir, name));
	for (const folder of [bin, temporary]) mkdirSync(folder);
	writeFileSync(join(bin, "npx"), '#!/bin/sh\necho "started with $4 holding $(cat "$5")"\nexec sleep 60\n');
	chmodSync(join(bin, "npx"), 0o755);
	const ended = spawnSync("sh", ["-c", remoteScript(1), "sh", "instance", "list"], { encoding: "utf8", input: TOKEN, timeout: 20_000,
		env: { ...process.env, TMPDIR: temporary, PATH: bin + delimiter + process.env.PATH } });
	assert.equal(ended.stdout, `started with --config holding ${TOKEN}\n`);
	assert.equal(ended.status, 124, "the shell ended by itself");
	assert.deepEqual(readdirSync(temporary), []);
});

test("a malformed local config is reported without echoing its content", () => {
	const files = { "clusters.json": `{ "vm": { "url": "https://vm.example/", "token": ${TOKEN} } }` };
	assert.throws(() => readRemoteCluster("vm", { file: "clusters.json", read: name => files[name], exists: () => true }),
		error => /is not valid JSON$/.test(error.message) && !error.message.includes(TOKEN.slice(0, 6)));
});

test("ctl refuses global options anywhere and local-config commands on remote clusters, even with --write", async () => {
	const ran = [];
	const run = async (cluster, fn) => fn({ ctl: (...args) => { ran.push([cluster, ...args]); return "ok"; } });
	for (const argv of [
		["--cluster", "vm", "instance", "list", "--config", "/clusterio/tokens/config-control.json"],
		["--cluster", "vm", "instance", "list", "--plugin-list=/tmp/evil.json"],
		["instance", "list", "--log-level", "silly"],
		["--cluster", "vm", "--write", "config", "list"],
		["--cluster", "vm", "--write", "plugin", "list"],
	]) {
		const err = sink();
		assert.equal(await ctlMain(argv, { run, out: sink(), err }), 2, argv.join(" "));
		assert.match(err.text(), /^Refusing/);
	}
	assert.deepEqual(ran, [], "nothing reached clusterioctl");
	assert.equal(await ctlMain(["--write", "config", "list"], { run, out: sink(), err: sink() }), 0, "the local dev cluster may inspect its own config");
});

test("ctl sends nothing when Git Bash rewrote a slash command, and never mistakes other text for one", async () => {
	const ran = [];
	const run = async (cluster, fn) => fn({ ctl: (...args) => { ran.push(args.at(-1)); return "ok"; } });
	const send = async text => { const err = sink(); return [await ctlMain(["--write", "instance", "send-rcon", "Delta", text], { run, out: sink(), err }), err.text()]; };
	// The left side is what Git Bash made of the right side.
	for (const [rewritten, typed] of [
		["C:/Program Files/Git/lock-status", "/lock-status"],
		["C:/Program Files/Git/sc game.print(1)", "/sc game.print(1)"],
		["C:/Program Files/Git/c game.print(1)", "/c game.print(1)"],
		["C:/Program Files (x86)/Git/players online", "/players online"],
		["C:/Users/someone/AppData/Local/Programs/Git/lock-status", "/lock-status"],
		["D:/PortableGit/lock-status", "/lock-status"],
		["H:/", "/h"],
	]) {
		const [code, text] = await send(rewritten);
		assert.equal(code, 2, rewritten);
		assert.ok(text.startsWith(`Nothing was sent to Delta: Git Bash rewrote "${typed}" to "${rewritten}".`), text);
		assert.match(text, /MSYS_NO_PATHCONV=1 node tools\/clusterio\/ctl\.mjs/);
	}
	// With a URL in it the text becomes a list of paths: its other characters change too, so the message cannot say what was typed.
	for (const rewritten of ["C:\\Program Files\\Git\\shout see https;\\example.com", 'C:\\Program Files\\Git\\sc rcon.print("x;C:\\Program Files\\Git\\y")',
		"C:\\Users\\someone\\AppData\\Local\\Programs\\Git\\w bob http;\\\\a\\b"]) {
		const [code, text] = await send(rewritten);
		assert.equal(code, 2, rewritten);
		assert.ok(text.startsWith(`Nothing was sent to Delta: Git Bash rewrote the slash command to "${rewritten}". Repeat the command with MSYS_NO_PATHCONV=1`), text);
	}
	assert.deepEqual(ran, []);
	const legitimate = ["/lock-status", "/shout see https://example.com", "/sc rcon.print('C:/Program Files/Git/lock-status')", "Git/hello", "hello C:/Program Files/Git/", "C:/Users/someone/source/Git/repo has the map",
		"C: is full", "//lock-status", "see D:/maps/save.zip"];
	for (const text of legitimate) assert.equal((await send(text))[0], 0, text);
	assert.deepEqual(ran, legitimate);
});

test("ctl allows only read-only commands without --write", async () => {
	assert.ok(isReadOnly(["instance", "list"]));
	assert.ok(isReadOnly(["mod-pack", "show", "3"]));
	assert.ok(isReadOnly(["surface-export", "conflicts"]), "listing quarantined platforms only reads");
	assert.ok(!isReadOnly(["surface-export", "resolve-platform"]));
	assert.ok(isReadOnly(["cluster-pause", "status", "--watch"]), "reading or watching the cluster pause state only reads");
	assert.ok(!isReadOnly(["cluster-pause", "pause"]));
	assert.ok(!isReadOnly(["cluster-pause", "resume"]));
	assert.ok(!isReadOnly(["instance", "stop", "fact1"]));
	assert.ok(!isReadOnly(["instance", "config", "set", "fact1", "x", "y"]));
	assert.ok(!isReadOnly(["instance", "send-rcon", "fact1", "/sc game.print(1)"]));
	const ran = [];
	const run = async (cluster, fn) => fn({ ctl: (...args) => { ran.push([cluster, ...args]); return "ok"; } });
	const err = sink();
	assert.equal(await ctlMain(["--cluster", "vm", "instance", "stop", "fact1"], { run, out: sink(), err }), 2);
	assert.match(err.text(), /without --write/);
	assert.equal(ran.length, 0);
	assert.equal(await ctlMain(["--cluster", "vm", "--write", "instance", "stop", "fact1"], { run, out: sink(), err: sink() }), 0);
	assert.equal(await ctlMain(["instance", "list"], { run, out: sink(), err: sink() }), 0);
	assert.deepEqual(ran, [["vm", "instance", "stop", "fact1"], ["dev", "instance", "list"]]);
});

test("instance lists parse by header, skipping the rule line", () => {
	const rows = parseInstanceList("name | id | status\n----------------\nfact1 | 1 | running\nfact2 | 2 | stopped\n");
	assert.deepEqual(rows.map(row => [row.name, row.status]), [["fact1", "running"], ["fact2", "stopped"]]);
	assert.deepEqual(parseInstanceList("error: not connected"), []);
});

test("the snapshot Lua is one line and refuses unsafe player names", () => {
	assert.ok(!snapshotLua("solarcloud7").includes("\n"));
	assert.throws(() => snapshotLua('x") game.print("y'), /Unsupported player name/);
});

const armor = (quality = "normal", equipment = [{ item: "solar-panel-equipment", quality: "normal" }]) => [
	{ item: "modular-armor", quality, count: 1, location: "armor" },
	...equipment.map(e => ({ item: e.item, quality: e.quality, count: 1, location: "grid:armor" })),
];
const observed = (possessions, extra = {}) => ({ observation: "observed", connected: true, controller: "character",
	body: { unit: 1, surface: "nauvis", possessions }, ...extra });

test("the diff proves conservation only from complete observations", () => {
	const before = { instances: {
		a: observed([...armor(), { item: "iron-plate", quality: "normal", count: 5, location: "main" }]),
		b: observed([], { connected: false }),
	} };
	const moved = { instances: {
		a: observed([{ item: "iron-plate", quality: "normal", count: 5, location: "main" }]),
		b: observed(armor(), { aboard: "ship" }),
	} };
	const result = diffSnapshots(before, moved);
	assert.ok(result.conserved && result.complete, result.lines.join("\n"));
	assert.ok(result.lines.some(line => line.includes("armor modular-armor -1")));
	assert.equal(result.lines.at(-1), "totals: unchanged across all instances (nothing created or lost)");
	const duplicated = structuredClone(moved);
	duplicated.instances.a.body.possessions.push(...armor());
	const dup = diffSnapshots(before, duplicated);
	assert.ok(dup.complete && !dup.conserved && dup.lines.at(-1).includes("CHANGED modular-armor +1, solar-panel-equipment +1"));
});

test("moving an item between locations is conserved, but losing a cursor stack or equipment is not", () => {
	const base = observed([...armor(), { item: "copper-plate", quality: "normal", count: 100, location: "cursor" }]);
	const intoMain = observed([...armor(), { item: "copper-plate", quality: "normal", count: 100, location: "main" }]);
	assert.ok(diffSnapshots({ instances: { a: base } }, { instances: { a: intoMain } }).conserved, "cursor to main is a move, not a loss");
	const cursorLost = diffSnapshots({ instances: { a: base } }, { instances: { a: observed(armor()) } });
	assert.ok(cursorLost.complete && !cursorLost.conserved && cursorLost.lines.at(-1).includes("copper-plate -100"));
	const equipmentLost = diffSnapshots({ instances: { a: base } }, { instances: { a: observed([...armor("normal", []), base.body.possessions[2]]) } });
	assert.ok(!equipmentLost.conserved && equipmentLost.lines.at(-1).includes("solar-panel-equipment -1"));
	const qualityChanged = diffSnapshots({ instances: { a: base } },
		{ instances: { a: observed([...armor("normal", [{ item: "solar-panel-equipment", quality: "rare" }]), base.body.possessions[2]]) } });
	assert.ok(!qualityChanged.conserved && qualityChanged.lines.at(-1).includes("solar-panel-equipment -1, solar-panel-equipment@rare +1"));
});

test("failed, missing and unavailable observations never produce a verdict", () => {
	const failed = { instances: { a: { success: false, error: "Lua snapshot failed" } } };
	const bothFailed = diffSnapshots(failed, failed);
	assert.ok(!bothFailed.complete && !bothFailed.conserved);
	assert.match(bothFailed.lines.at(-1), /UNKNOWN, evidence incomplete: no instance was observed in the before snapshot/);
	assert.match(bothFailed.lines.at(-1), /snapshot failed: Lua snapshot failed/);
	const empty = diffSnapshots({ instances: {} }, { instances: {} });
	assert.ok(!empty.complete && !empty.conserved, "no observed instances is not evidence of conservation");
	const absent = { instances: { a: { observation: "absent" } } };
	const allAbsent = diffSnapshots(absent, absent);
	assert.ok(allAbsent.complete && allAbsent.conserved, "an explicitly observed absence is complete evidence");
	const other = diffSnapshots({ instances: { a: observed([]) } }, { instances: { a: observed([]), b: observed([]) } });
	assert.ok(!other.complete && other.lines.at(-1).includes("different instances"));
});

test("a snapshot records stopped and failing instances as unavailable with a reason", async () => {
	const lua = name => { if (name === "broken") throw new Error("rcon timeout"); return name === "gone" ? { observation: "absent" } : observed([]); };
	const run = async (_cluster, fn) => fn({ ctl: () => "name | status\n---\nup | running\ndown | stopped\nbroken | running\ngone | running\n", lua });
	const state = await takeSnapshot("test", "player", { run });
	assert.equal(state.instances.up.observation, "observed");
	assert.deepEqual(state.instances.down, { observation: "unavailable", reason: "instance stopped" });
	assert.equal(state.instances.broken.observation, "unavailable");
	assert.match(state.instances.broken.reason, /query failed: rcon timeout/);
	assert.deepEqual(state.instances.gone, { observation: "absent" });
	assert.ok(!diffSnapshots(state, state).complete, "an unavailable instance leaves the verdict unknown");
});

test("gear waiting in arrival records and manifests counts, and different players or clusters are not compared", () => {
	const armorAboard = observed(armor());
	const arrived = { ...observed([]), pending: armor().map(p => ({ ...p, location: "pending:arrival:transfer-1" })) };
	const handedOver = diffSnapshots({ cluster: "vm", player: "p", instances: { a: armorAboard } }, { cluster: "vm", player: "p", instances: { a: arrived } });
	assert.ok(handedOver.conserved, "armor waiting for delivery is still the player's");
	const mixed = diffSnapshots({ cluster: "vm", player: "p", instances: { a: armorAboard } }, { cluster: "vm", player: "q", instances: { a: armorAboard } });
	assert.ok(!mixed.complete && mixed.lines.at(-1).includes("different players"));
	const clusters = diffSnapshots({ cluster: "dev", player: "p", instances: { a: armorAboard } }, { cluster: "vm", player: "p", instances: { a: armorAboard } });
	assert.ok(!clusters.complete && clusters.lines.at(-1).includes("different clusters"));
});
