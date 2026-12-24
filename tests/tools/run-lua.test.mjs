import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
	EXIT_RECORD_FAILED, MAX_COMMAND_BYTES, RESULT_MARKER, buildCommand, findRunningInstance, main, parseArgs, parseRunReply, substitute, wrapChunk,
} from "../../tools/clusterio/run-lua.mjs";

const require = createRequire(import.meta.url);
const luaparse = require("../../docker/seed-data/external_plugins/surface_export/scripts/vendor/luaparse.cjs");

function capture() {
	const text = { out: "", err: "" };
	return { text, out: { write: s => { text.out += s; } }, err: { write: s => { text.err += s; } } };
}

const listed = [{ name: "Dev One", id: 11, status: "running" }, { name: "Sigma", id: 12, status: "running" }, { name: "Nope", id: 13, status: "running" }];

function fakeCluster(answer, calls = [], instances = listed) {
	return async (cluster, fn) => fn({ ctl: (...args) => {
		calls.push([cluster, ...args]);
		if (args[1] === "list") {
			if (instances instanceof Error) throw instances;
			return JSON.stringify(instances);
		}
		if (answer instanceof Error) throw answer;
		return answer;
	} });
}

const sends = calls => calls.filter(call => call[2] === "send-rcon");

const files = source => (file, encoding) => {
	assert.equal(encoding, "utf8");
	if (!Object.hasOwn(source, file)) throw new Error(`ENOENT: no such file or directory, open '${file}'`);
	return source[file];
};

const result = value => `${RESULT_MARKER}${JSON.stringify(value)}`;
const defaults = { cluster: "dev", instance: "Dev One", file: "probe.lua", set: {}, write: false, json: false, out: null, help: false };

test("arguments: instance and file are required, --set collects KEY=value pairs, repeats and strangers are refused", () => {
	assert.deepEqual(parseArgs(["--instance", "Dev One", "--file", "probe.lua"]), defaults);
	assert.deepEqual(parseArgs(["--cluster=vm", "--instance=42", "--file", "a.lua", "--set", "NAME=Dev Two", "--set=COUNT=-5", "--set", "EMPTY=",
		"--set", "EQ=a=b", "--write", "--json", "--out", "runs.jsonl"]),
	{ cluster: "vm", instance: "42", file: "a.lua", set: { NAME: "Dev Two", COUNT: "-5", EMPTY: "", EQ: "a=b" }, write: true, json: true, out: "runs.jsonl", help: false });
	assert.equal(parseArgs(["--help"]).help, true);
	assert.throws(() => parseArgs(["--file", "a.lua"]), /--instance is required/);
	assert.throws(() => parseArgs(["--instance", "x"]), /--file is required/);
	for (const argv of [["--instance", "x", "--file", "a.lua", "--lua", "return 1"], ["--instance", "x", "--file", "a.lua", "/sc game.print(1)"],
		["--instance", "x", "--file"], ["--instance", "--file", "a.lua"], ["--instance=", "--file", "a.lua"],
		["--instance", "x", "--instance", "y", "--file", "a.lua"], ["--instance", "x", "--file", "a.lua", "--set", "NOEQUALS"],
		["--instance", "x", "--file", "a.lua", "--set", "1BAD=x"], ["--instance", "x", "--file", "a.lua", "--set", "A=1", "--set", "A=2"],
		["--instance", "x", "--file", "a.lua", "--write=yes"], ["--instance=-x", "--file", "a.lua"], ["--instance", "x", "--file=--write"],
		["--instance", "x", "--file", "a.lua", "--out=-"], ["--cluster=-vm", "--instance", "x", "--file", "a.lua"]]) {
		assert.throws(() => parseArgs(argv), Error, argv.join(" "));
	}
});

test("placeholders are replaced in one pass; a leftover placeholder or an unused --set is refused", () => {
	assert.equal(substitute("return {name = \"@NAME@\", n = @N@, again = \"@NAME@\"}", { NAME: "Dev Two", N: "3" }),
		"return {name = \"Dev Two\", n = 3, again = \"Dev Two\"}");
	assert.equal(substitute("return \"@A@\"", { A: "$& @B@ $1" }), "return \"$& @B@ $1\"", "values are literal and not substituted again");
	assert.equal(substitute("return \"user@host\", 1 @ 2", {}), "return \"user@host\", 1 @ 2", "an @ outside @KEY@ is left alone");
	assert.throws(() => substitute("return @A@ + @B@ + @C@", { A: "1" }), /no --set for placeholders @B@, @C@/);
	assert.throws(() => substitute("return 1", { UNUSED: "x" }), /--set UNUSED matches no @KEY@ placeholder/);
	assert.throws(() => substitute("return @A@", { A: "1", a: "2" }), /--set a matches no/, "keys are case-sensitive");
});

test("the wrapped command keeps the file's lines, survives a trailing comment, and parses as Lua 5.2", () => {
	const chunk = "local tick = game.tick -- the current tick\nreturn {tick = tick} -- trailing comment";
	const command = wrapChunk(chunk);
	assert.match(command, /^\/sc local run_lua_ok, run_lua_value = pcall\(function\(\) local tick = game\.tick -- the current tick\n/);
	assert.equal(command.split("\n")[1], "return {tick = tick} -- trailing comment", "chunk line N is command line N");
	assert.match(command.split("\n")[2], /^end\)$/);
	assert.ok(command.endsWith(`rcon.print("${RESULT_MARKER}" .. run_lua_reply)`));
	luaparse.parse(command.slice("/sc ".length), { luaVersion: "5.2" });
	assert.ok(command.includes("pcall(helpers.table_to_json, {ok = true, value = run_lua_value})"), "encoding errors are caught");
	assert.ok(command.includes("{ok = false, error = tostring(run_lua_value)}"));
});

test("the file is normalized, an empty chunk is refused, and a command over the RCON limit is refused rather than truncated", () => {
	const command = buildCommand("﻿local a = 1\r\nreturn a\r\n", {});
	assert.ok(command.startsWith("/sc local run_lua_ok, run_lua_value = pcall(function() local a = 1\nreturn a\n\nend)"));
	assert.ok(!command.includes("\r") && !command.includes("﻿"));
	assert.throws(() => buildCommand(" \n\t", {}), /the chunk is empty/);
	const overhead = Buffer.byteLength(wrapChunk(""), "utf8");
	assert.doesNotThrow(() => buildCommand(`return "${"x".repeat(MAX_COMMAND_BYTES - overhead - 9)}"`, {}));
	assert.throws(() => buildCommand(`return "${"x".repeat(MAX_COMMAND_BYTES - overhead - 8)}"`, {}), new RegExp(`is ${MAX_COMMAND_BYTES + 1} bytes; the RCON limit is ${MAX_COMMAND_BYTES}.*not split or truncated`));
	assert.throws(() => buildCommand(`return "@V@"`, { V: "é".repeat(MAX_COMMAND_BYTES) }), /bytes; the RCON limit/, "the limit counts UTF-8 bytes after substitution");
});

test("replies: the last result line wins, other lines are the chunk's output, and anything without a result is an error", () => {
	assert.deepEqual(parseRunReply(`hello\n${result({ ok: true, value: { tick: 5 } })}\n`), { ok: true, ran: true, value: { tick: 5 }, output: ["hello"] });
	assert.deepEqual(parseRunReply(`${RESULT_MARKER}fake\n${result({ ok: true, value: false })}`), { ok: true, ran: true, value: false, output: [`${RESULT_MARKER}fake`] });
	assert.deepEqual(parseRunReply(result({ ok: true })), { ok: true, ran: true, value: null, output: [] }, "a nil return is null");
	assert.deepEqual(parseRunReply(result({ ok: false, error: "[string \"...\"]:2: attempt to index nil" })),
		{ ok: false, ran: true, error: "[string \"...\"]:2: attempt to index nil", output: [] });
	const noResult = parseRunReply("Cannot execute command. Error: [string \"...\"]:1: unexpected symbol near 'end'");
	assert.equal(noResult.ran, null);
	assert.match(noResult.error, /replied without a result, so whether the chunk ran is not known: Cannot execute command/);
	assert.match(parseRunReply("").error, /replied without a result, so whether the chunk ran is not known: \(empty\)/);
	assert.match(parseRunReply(`${RESULT_MARKER}{broken`).error, /result line is not JSON/);
	assert.match(parseRunReply(`${RESULT_MARKER}{"value":1}`).error, /has no ok flag/);
});

test("without --write nothing is read or sent and the run is refused", async () => {
	let reached = 0;
	const io = capture();
	const code = await main(["--instance", "Dev One", "--file", "probe.lua"], {
		...io, run: async () => { reached += 1; }, read: () => { reached += 1; return "return 1"; }, append: () => { reached += 1; },
	});
	assert.equal(code, 2);
	assert.match(io.text.err, /^Refusing to run probe\.lua on Dev One \(dev\) without --write: a Lua chunk can change game state/);
	assert.equal(io.text.out, "");
	assert.equal(reached, 0);
});

test("a successful run sends the wrapped chunk to the named instance, prints output and the value, and appends a record", async () => {
	const calls = [];
	const appended = [];
	const io = capture();
	const code = await main(["--instance", "Dev One", "--file", "probe.lua", "--set", "SURFACE=nauvis", "--write", "--out", "runs.jsonl"], {
		...io, run: fakeCluster(`printed by the chunk\n${result({ ok: true, value: { tick: 99 } })}\n`, calls),
		read: files({ "probe.lua": "rcon.print(\"printed by the chunk\")\nreturn {tick = game.get_surface(\"@SURFACE@\") and game.tick}" }),
		append: (file, text) => appended.push([file, text]), now: () => new Date("2026-12-05T10:00:00.000Z"),
	});
	assert.equal(code, 0, io.text.err);
	assert.deepEqual(calls.map(call => call.slice(0, 4)), [["dev", "instance", "list", "--output"], ["dev", "instance", "send-rcon", "11"]],
		"the instance is resolved to a running id before the send");
	assert.ok(calls[1][4].includes("game.get_surface(\"nauvis\")") && !calls[1][4].includes("@SURFACE@"));
	assert.equal(io.text.out, "printed by the chunk\n{\n  \"tick\": 99\n}\n");
	assert.equal(io.text.err, "", "no reminder on dev");
	assert.deepEqual(appended[0], ["runs.jsonl", ""], "--out is checked for appending before the send");
	assert.equal(appended.length, 2);
	assert.equal(appended[1][0], "runs.jsonl");
	assert.ok(appended[1][1].endsWith("\n") && !appended[1][1].slice(0, -1).includes("\n"));
	assert.deepEqual(JSON.parse(appended[1][1]), { at: "2026-12-05T10:00:00.000Z", cluster: "dev", instance: "Dev One", file: "probe.lua",
		set: { SURFACE: "nauvis" }, ok: true, ran: true, value: { tick: 99 }, output: ["printed by the chunk"] });
});

test("a chunk that returns nothing says so", async () => {
	const io = capture();
	assert.equal(await main(["--instance", "Dev One", "--file", "probe.lua", "--write"],
		{ ...io, run: fakeCluster(result({ ok: true })), read: files({ "probe.lua": "local a = 1" }) }), 0);
	assert.equal(io.text.out, "null\n");
	assert.equal(io.text.err, "Dev One on dev: the chunk ran and returned nothing\n");
});

test("a Lua error, a reply without a result and a failure after the send exit 1 with {ok:false,error}, and each is recorded", async () => {
	for (const [answer, pattern, ran] of [
		[result({ ok: false, error: "[string \"...\"]:1: boom" }), /\[string "\.\.\."\]:1: boom/, true],
		["Cannot execute command. Error: [string \"...\"]:1: '=' expected near 'x'", /replied without a result, so whether the chunk ran is not known: Cannot execute command/, null],
		[new Error("Error: RCON connection lost"), /the command failed after it was sent, so whether the chunk ran is not known: Error: RCON connection lost/, null],
	]) {
		const appended = [];
		const io = capture();
		const code = await main(["--instance", "Nope", "--file", "probe.lua", "--write", "--json", "--out", "runs.jsonl"], {
			...io, run: fakeCluster(answer), read: files({ "probe.lua": "return 1" }), append: (file, text) => appended.push(text),
		});
		assert.equal(code, 1);
		const printed = JSON.parse(io.text.out);
		assert.equal(printed.ok, false);
		assert.match(printed.error, pattern);
		assert.match(io.text.err, /^Nope on dev: /);
		assert.equal(printed.ran, ran);
		assert.equal(appended[0], "");
		assert.equal(JSON.parse(appended[1]).ok, false);
		assert.match(JSON.parse(appended[1]).error, pattern);
	}
});

test("failures before the send say nothing was sent: an unknown cluster, a failed instance list, an unknown or stopped instance", async () => {
	for (const [run, pattern] of [
		[async () => { throw new Error("No cluster \"vm\" in tools/clusterio/remote-clusters.local.json. Known: none"); }, /nothing was sent: No cluster "vm"/],
		[fakeCluster(result({ ok: true, value: 1 }), [], new Error("clusterioctl instance list: error during connect: Docker Desktop is not running")),
			/nothing was sent: clusterioctl instance list: error during connect: Docker Desktop is not running/],
		[fakeCluster(result({ ok: true, value: 1 }), [], [{ name: "Other", id: 1, status: "running" }]), /nothing was sent: no instance matches "Gone"; instances: Other \(id 1, running\)/],
		[fakeCluster(result({ ok: true, value: 1 }), [], [{ name: "Gone", id: 2, status: "stopped" }]), /nothing was sent: instance Gone \(id 2\) is stopped, not running/],
		[fakeCluster(result({ ok: true, value: 1 }), [], [{ name: "Gone", id: 2, status: "running" }, { name: "Gone", id: 3, status: "running" }]), /nothing was sent: 2 instances match "Gone"/],
	]) {
		const calls = [];
		const appended = [];
		const io = capture();
		const wrapped = async (cluster, fn) => run(cluster, transport => fn({ ctl: (...args) => { calls.push(args); return transport.ctl(...args); } }));
		const code = await main(["--instance", "Gone", "--file", "probe.lua", "--write", "--json", "--out", "runs.jsonl"],
			{ ...io, run: wrapped, read: files({ "probe.lua": "return 1" }), append: (file, text) => appended.push(text) });
		assert.equal(code, 1);
		const printed = JSON.parse(io.text.out);
		assert.equal(printed.ran, false);
		assert.match(printed.error, pattern);
		assert.ok(!printed.error.includes("not known"));
		assert.equal(sends(calls.map(args => ["", ...args])).length, 0);
		assert.equal(JSON.parse(appended[1]).ran, false);
	}
	assert.deepEqual(findRunningInstance(JSON.stringify(listed), "12"), listed[1], "an all-digit value is an id");
	assert.throws(() => findRunningInstance("error: not connected", "Dev One"), /no JSON array/);
});

test("a remote cluster gets a one-line reminder before the run; --json prints the envelope", async () => {
	const calls = [];
	const io = capture();
	const code = await main(["--cluster", "vm", "--instance", "Sigma", "--file", "probe.lua", "--write", "--json"],
		{ ...io, run: fakeCluster(result({ ok: true, value: 7 }), calls), read: files({ "probe.lua": "return 7" }) });
	assert.equal(code, 0);
	assert.equal(io.text.err, "run-lua: running probe.lua on instance Sigma of cluster vm\n");
	assert.deepEqual(JSON.parse(io.text.out), { ok: true, ran: true, value: 7, output: [] });
	assert.equal(sends(calls)[0][0], "vm");
	assert.equal(sends(calls)[0][4], wrapChunk("return 7"));
});

test("placeholder problems, an unreadable file and an oversized chunk exit 2 before anything is sent", async () => {
	for (const [argv, source, pattern] of [
		[["--set", "A=1"], "return @A@ + @B@", /no --set for placeholder @B@/],
		[["--set", "A=1", "--set", "B=2"], "return @A@", /--set B matches no @KEY@ placeholder/],
		[[], "return @A@", /no --set for placeholder @A@/],
		[[], `return "${"x".repeat(MAX_COMMAND_BYTES)}"`, /the RCON limit is/],
		[["--file", "missing.lua"], null, /ENOENT/],
	]) {
		let sent = 0;
		const io = capture();
		const argvFull = ["--instance", "Dev One", "--write", ...(argv.includes("--file") ? [] : ["--file", "probe.lua"]), ...argv];
		const code = await main(argvFull, { ...io, run: async () => { sent += 1; }, read: files(source === null ? {} : { "probe.lua": source }), append: () => { sent += 1; } });
		assert.equal(code, 2, argvFull.join(" "));
		assert.match(io.text.err, pattern);
		assert.equal(sent, 0);
	}
});

test("an --out file that cannot be appended is refused with exit 2 before anything is sent", async () => {
	const calls = [];
	const io = capture();
	const code = await main(["--instance", "Dev One", "--file", "probe.lua", "--write", "--out", "missing/runs.jsonl"], {
		...io, run: fakeCluster(result({ ok: true, value: 1 }), calls), read: files({ "probe.lua": "return 1" }),
		append: () => { throw new Error("ENOENT: no such file or directory, open 'missing/runs.jsonl'"); },
	});
	assert.equal(code, 2);
	assert.equal(calls.length, 0);
	assert.equal(io.text.out, "");
	assert.match(io.text.err, /^missing\/runs\.jsonl: the run record cannot be appended, so nothing was sent: ENOENT/);
});

test("a record that fails after the send exits with the record-failed code and says whether the chunk ran", async () => {
	for (const [answer, sentence, json] of [
		[result({ ok: true, value: 1 }), /The chunk DID run; do not run it again/, 1],
		[result({ ok: false, error: "boom" }), /The chunk DID run/, null],
		[new Error("timeout"), /Whether the chunk ran is not known/, null],
	]) {
		const calls = [];
		let appends = 0;
		const io = capture();
		const code = await main(["--instance", "Dev One", "--file", "probe.lua", "--write", "--out", "runs.jsonl"], {
			...io, run: fakeCluster(answer, calls), read: files({ "probe.lua": "return 1" }),
			append: () => { appends += 1; if (appends > 1) throw new Error("ENOSPC: no space left on device"); },
		});
		assert.equal(code, EXIT_RECORD_FAILED);
		assert.equal(sends(calls).length, 1);
		assert.match(io.text.err, /runs\.jsonl: the run record was not written \(/);
		assert.match(io.text.err, sentence);
		assert.match(io.text.err, /ENOSPC/);
		if (json !== null) assert.equal(io.text.out, `${json}\n`);
	}
	assert.equal(EXIT_RECORD_FAILED, 5);
	const io = capture();
	let appends = 0;
	assert.equal(await main(["--instance", "Gone", "--file", "probe.lua", "--write", "--out", "runs.jsonl"], {
		...io, run: fakeCluster(result({ ok: true, value: 1 }), [], []), read: files({ "probe.lua": "return 1" }),
		append: () => { appends += 1; if (appends > 1) throw new Error("ENOSPC"); },
	}), 1, "nothing was sent, so the plain failure code stands");
	assert.match(io.text.err, /\(Nothing was sent\.\)/);
});

test("usage errors exit 2 and help exits 0 without reaching the cluster", async () => {
	let reached = 0;
	for (const argv of [[], ["--instance", "x"], ["--instance", "x", "--file", "a.lua", "--bogus"]]) {
		const io = capture();
		assert.equal(await main(argv, { ...io, run: async () => { reached += 1; } }), 2);
		assert.match(io.text.err, /^usage:/);
	}
	const io = capture();
	assert.equal(await main(["--help"], { ...io, run: async () => { reached += 1; } }), 0);
	assert.match(io.text.out, /^usage:/);
	assert.equal(reached, 0);
});
