import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createClusterTransport, execFileBlocking } from "../../tools/shared/cluster-transport.mjs";
import { withCluster } from "../../tools/shared/remote-cluster.mjs";
import { main as ctl } from "../../tools/clusterio/ctl.mjs";
import { main as runLua } from "../../tools/clusterio/run-lua.mjs";
import { main as onlinePlayers } from "../../tools/clusterio/online-players.mjs";
import { main as loadedBuild, probeLoadedBuilds } from "../../tools/clusterio/loaded-build.mjs";
import { main as readClusterLogs, readCommandLines } from "../../tools/clusterio/read-cluster-logs.mjs";

const TOKEN = "secret-token-value";
const BUILD = "a".repeat(32);
const LIST = JSON.stringify([{ name: "Alpha", id: 1, status: "running" }, { name: "Beta", id: 2, status: "running" }]);
const NEVER_SHOWN = /docker exec|sh -c|mktemp|umask|Command failed|spawnargs|secret-token|controller_url|run_lua_ok|connected_players/;

// cluster-transport.test.mjs exercises the real blocking and async child adapters.
// These are their failure shapes at the exec boundary, before transport redaction.
const FAILURES = {
	"exit 1 with stderr": [{ status: 1, stderr: "[error] Error running command: boom\n    at stack (x.js:1)" }, /Error running command: boom(?!.*stack)/],
	"exit 0 with only stderr": [{ status: 0, stderr: "[error] Attempt to set x failed; set back to previous value" }, /exited with code 0 without a result; it had printed: Attempt to set x failed/],
	"exit 1 silent": [{ status: 1 }, /exited with code 1 and printed nothing/],
	"time limit": [{ code: "ETIMEDOUT" }, /no answer within 0\.5 s/],
	"killed by a signal": [process.platform === "win32" ? { status: 143 } : { signal: "SIGTERM" }, /stopped by signal SIGTERM before it answered/],
	"docker missing": [{ code: "ENOENT" }, /docker could not be started: it is not installed or not on the PATH/],
	"control config on stderr": [{ status: 1, echoInput: true }, /\[control config\]/],
};

function reply(result, options) {
	if (typeof result === "string") return result;
	throw Object.assign(new Error("Command failed: docker exec"), { status: null, stdout: "", stderr: "" },
		result, result.echoInput ? { stderr: options.input } : {});
}

function healthy(command) {
	if (command.includes("run-lua:")) return 'run-lua:{"ok":true,"value":{"tick":5}}';
	if (command.includes("get_module_build_id")) return JSON.stringify({ version: "1.0.0", buildId: BUILD });
	if (command.includes("connected_players")) {
		return JSON.stringify({ count: 0, players: {}, paused: false, tick: 5, version: "1.0.0", locks: {}, ships: {},
			work: { locked_platforms: 0, async_jobs: 0, import_sessions: 0, destination_holds: 0, latch_rearm_jobs: 0, surface_export_pending_arrivals: 0 } });
	}
	return "pong";
}

function cluster(answer, failing = "Beta") {
	const exec = (program, args, options) => {
		if (args.includes("list")) return failing === "list" ? reply(answer(""), options) : LIST;
		const [target, command] = args.slice(args.indexOf("send-rcon") + 1);
		return target === "1" ? healthy(command) : reply(answer(command), options);
	};
	const read = () => JSON.stringify({ contract: { url: "https://controller.example/", token: TOKEN } });
	return (name, fn) => withCluster(name, fn, { exec, execAsync: async (...args) => exec(...args), read,
		requestTimeoutMs: 500, readTimeoutMs: 500 });
}

const expectFor = () => ({ version: "1.0.0", buildId: BUILD, source: "fixture" });
const online = gate => (io, run) => onlinePlayers(["--cluster", "contract", ...gate], { ...io, run });
// Exit codes for: an answer, an empty answer, an answer that is no JSON, a failed instance, a failed instance list.
const TOOLS = {
	"ctl": [(io, run) => ctl(["--cluster", "contract", "--write", "instance", "send-rcon", "Beta", "/sc rcon.print(1)"], { ...io, run }), 0, 3, 0, 1],
	"run-lua": [(io, run) => runLua(["--cluster", "contract", "--instance", "Beta", "--file", "x.lua", "--write"], { ...io, run, read: () => "return {tick = 5}" }), 0, 1, 1, 1, 1],
	"online-players": [online([]), 0, 4, 4, 4, 1],
	"online-players --require-empty": [online(["--require-empty"]), 0, 4, 4, 4, 1],
	"online-players --require-idle": [online(["--require-idle"]), 0, 4, 4, 4, 1],
	"online-players --require-idle --json": [online(["--require-idle", "--json"]), 0, 4, 4, 4, 1],
	"loaded-build": [(io, run) => loadedBuild(["--cluster", "contract"], { ...io, probe: name => probeLoadedBuilds(name, { run, expectFor }) }), 0, 1, 1, 1, 1],
};

async function outcome(call, ...rest) {
	const text = { out: "", err: "" };
	const code = await call({ out: { write: part => { text.out += part; } }, err: { write: part => { text.err += part; } } }, ...rest);
	return { code, all: text.out + text.err, ...text };
}

for (const [name, [call, answered, empty, broken, failed, unlisted]] of Object.entries(TOOLS)) {
	test(`${name}: an answer, an empty answer and an answer that is no JSON`, async () => {
		const answer = await outcome(call, cluster(healthy));
		assert.equal(answer.code, answered, answer.all);
		assert.notEqual(answer.out.trim(), "");
		const nothing = await outcome(call, cluster(() => ""));
		assert.equal(nothing.code, empty, nothing.all);
		assert.match(nothing.all, /Beta.*empty/);
		const text = await outcome(call, cluster(() => "{broken"));
		assert.equal(text.code, broken, text.all);
		for (const result of [answer, nothing, text]) assert.doesNotMatch(result.all, NEVER_SHOWN);
		assert.match(text.all, name === "ctl" ? /^\{broken\n$/ : /Beta.*\{broken/);
	});

	test(`${name}: every failure names the instance and the reason`, async () => {
		for (const [failure, [child, reason]] of Object.entries(FAILURES)) {
			const instance = await outcome(call, cluster(() => child));
			assert.doesNotMatch(instance.all, NEVER_SHOWN);
			assert.equal(instance.code, failed, `${failure}: ${instance.all}`);
			const line = instance.all.split("\n").find(part => part.includes("Beta") && reason.test(part));
			assert.ok(line, `${failure}: ${instance.all}`);
			if (unlisted === undefined) continue;
			if (name !== "run-lua") assert.match(instance.out, /Alpha/, "the other instance's result is still shown");
			const list = await outcome(call, cluster(() => child, "list"));
			assert.doesNotMatch(list.all, NEVER_SHOWN);
			assert.equal(list.code, unlisted, `${failure}: ${list.all}`);
			assert.match(list.all, /contract.*clusterioctl instance list: /, failure);
			assert.match(list.all, reason, failure);
		}
	});
}

test("ctl: only a command that prints nothing at all has succeeded without output", async () => {
	const call = (args, script) => outcome((io, run) => ctl(["--write", ...args], { ...io, run }),
		(_, fn) => fn(createClusterTransport({ exec: (program, args, options) => execFileBlocking(process.execPath, ["-e", script], options) })));
	const noise = "console.error('npm notice New version of npm available\\n(node:7) [DEP0040] DeprecationWarning: old\\n(Use `node --trace-deprecation ...` to show where the warning was created)');";
	const stop = await call(["instance", "stop", "Beta"], noise);
	assert.deepEqual([stop.code, stop.all], [0, "dev: clusterioctl instance stop Beta succeeded and printed nothing\n"]);
	const silent = await call(["instance", "send-rcon", "Beta", "/sc x()"], noise);
	assert.equal(silent.code, 3);
	assert.match(silent.err, /Beta.*empty/);
	assert.doesNotMatch(silent.all, NEVER_SHOWN);
	const help = await call(["instance"], "console.error('clusterioctl instance\\n\\nInstance management\\n\\nOptions:\\n  --help  Show help')");
	assert.deepEqual([help.code, help.all], [1, "dev: clusterioctl instance: exited with code 0 without a result; it had printed: clusterioctl instance Instance management Options: --help Show help\n"]);
});

test("ctl: send-rcon is refused with --output, which would wrap an empty reply in JSON", async () => {
	for (const args of [["Beta", "/sc x()", "--output", "json"], ["--output", "json", "Beta", "/sc x()"], ["Beta", "/sc x()", "--output=wire"]]) {
		const { code, err, all } = await outcome((io, run) => ctl(["--write", "instance", "send-rcon", ...args], { ...io, run }), () => assert.fail("reached the cluster"));
		assert.equal(code, 2);
		assert.doesNotMatch(all, NEVER_SHOWN);
		assert.match(err, /^Refusing --output with send-rcon, nothing was sent/);
	}
});

for (const name of ["online-players", "online-players --require-idle", "loaded-build"]) {
	test(`${name}: concurrent requests retain list order even when replies arrive in reverse`, { timeout: 5000 }, async t => {
		const names = ["Alpha", "Beta", "Gamma"];
		const requests = new EventEmitter();
		const sent = [];
		const ctlAsync = async (...args) => {
			if (args[1] === "list") return JSON.stringify(names.map((name, i) => ({ name, id: i + 1, status: "running" })));
			const id = args[2];
			const response = once(requests, "reply-" + id, { signal: t.signal });
			sent.push(id);
			if (sent.length === names.length) requests.emit("all sent");
			await response;
			return healthy(args[3]);
		};
		const pending = once(requests, "all sent", { signal: t.signal });
		const result = outcome(TOOLS[name][0], (_, fn) => fn({ ctlAsync }));
		await pending;
		assert.deepEqual(sent.toSorted(), ["1", "2", "3"]);
		for (const id of ["3", "2", "1"]) requests.emit("reply-" + id);
		const { code, out, all } = await result;
		assert.equal(code, 0, all);
		assert.doesNotMatch(all, NEVER_SHOWN);
		assert.deepEqual(out.match(/\b(?:Alpha|Beta|Gamma)\b/g), names);
	});
}

test("read-cluster-logs: every unread source names the reason and the other sources are still read", async () => {
	const call = (io, result, unread) => readClusterLogs([], { ...io,
		readLines: async (_, args) => {
			if (unread !== "logs" || args[0] !== "logs") return { matches: ["error in a log"], dropped: 0, status: 0 };
			// Exercise the stream adapter only for the failing log, once per distinct failure.
			if (result.code === "ENOENT") return readCommandLines("no-such-docker-command", []);
			const script = result.signal ? "process.kill(process.pid, 'SIGTERM')"
				: `process.stderr.write(${JSON.stringify(result.stderr ?? "")}); process.exitCode = ${result.status}`;
			return readCommandLines(process.execPath, ["-e", script]);
		},
		cluster: { ...createClusterTransport({ exec: (_, args, options) => reply(result, options), requestTimeoutMs: 500 }),
			instanceDir: () => "/instance", ...(unread !== "list" && { ctl: () => "Alpha | running" }) } });
	const answer = await outcome(call);
	assert.equal(answer.code, 0, answer.all);
	assert.match(answer.out, /error in a log/);
	assert.doesNotMatch(answer.all, NEVER_SHOWN);
	for (const [failure, [child, reason]] of Object.entries(FAILURES)) {
		if (child.echoInput) continue; // Log reads have no remote control config.
		for (const unread of ["logs", "list"]) {
			if (unread === "logs" && (child.code === "ETIMEDOUT" || child.status === 0)) continue;
			const { code, all } = await outcome(call, child, unread);
			assert.equal(code, 1, `${failure}: ${all}`);
			assert.doesNotMatch(all, NEVER_SHOWN);
			const [, section] = all.split(unread === "logs" ? "\nController stdout\n" : "\nInstance status\n");
			const line = section.split("\n\n")[0].split("\n").find(part => /^Read failed: .*Search is incomplete\.$/.test(part));
			assert.ok(line, all);
			assert.match(line, reason, failure);
			assert.match(all, /error in a log/);
		}
	}
	const empty = await outcome(call, "", "list");
	assert.doesNotMatch(empty.all, NEVER_SHOWN);
	assert.match(empty.all, /Instance status\nclusterioctl instance list printed nothing/);
});

test("--help prints the usage and an unknown argument is refused with it, before anything is read or sent", () => {
	for (const tool of ["ctl", "run-lua", "online-players", "loaded-build", "read-cluster-logs"]) {
		const run = (...args) => spawnSync(process.execPath, [`tools/clusterio/${tool}.mjs`, ...args], { encoding: "utf8", env: { ...process.env, PATH: "", Path: "" } });
		const help = run("--help");
		assert.equal(help.status, 0, help.stderr);
		assert.match(help.stdout, new RegExp(`^usage: node tools/clusterio/${tool}\\.mjs`));
		const unknown = run("--no-such-argument");
		assert.equal(unknown.status, 2, unknown.stdout + unknown.stderr);
		assert.equal(unknown.stdout, "");
		assert.match(unknown.stderr, /usage: node tools\/clusterio\//);
		assert.match(unknown.stderr, /unsupported argument: --no-such-argument/);
	}
});
