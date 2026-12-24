import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createClusterTransport, execFileAsync, execFileBlocking } from "../../tools/shared/cluster-transport.mjs";
import { withCluster } from "../../tools/shared/remote-cluster.mjs";
import { main as ctl } from "../../tools/clusterio/ctl.mjs";
import { main as runLua } from "../../tools/clusterio/run-lua.mjs";
import { main as onlinePlayers } from "../../tools/clusterio/online-players.mjs";
import { main as loadedBuild, probeLoadedBuilds } from "../../tools/clusterio/loaded-build.mjs";
import { main as readClusterLogs } from "../../tools/clusterio/read-cluster-logs.mjs";

const TOKEN = "secret-token-value";
const BUILD = "a".repeat(32);
const LIST = JSON.stringify([{ name: "Alpha", id: 1, status: "running" }, { name: "Beta", id: 2, status: "running" }]);
const NEVER_SHOWN = /docker exec|sh -c|mktemp|umask|Command failed|spawnargs|secret-token|controller_url|run_lua_ok|connected_players/;

// Every failure is a real child process in the place of docker, so the tools see Node's own error objects.
const FAILURES = {
	"exit 1 with stderr": [{ script: "console.error('[error] Error running command: boom\\n    at stack (x.js:1)'); process.exitCode = 1" }, /Error running command: boom(?!.*stack)/],
	"exit 0 with only stderr": [{ script: "console.error('[error] Attempt to set x failed; set back to previous value')" }, /exited with code 0 without a result; it had printed: Attempt to set x failed/],
	"exit 1 silent": [{ script: "process.exitCode = 1" }, /exited with code 1 and printed nothing/],
	"time limit": [{ script: "setInterval(() => {}, 1000)", limitMs: 500 }, /no answer within 0\.5 s/],
	// On Windows a child stopped from outside only leaves its exit code: an outer "timeout 60" gave 143.
	"killed by a signal": [{ script: process.platform === "win32" ? "process.exit(143)" : "process.kill(process.pid, 'SIGTERM')" }, /stopped by signal SIGTERM before it answered/],
	"docker missing": [{ program: "no-such-docker-command" }, /docker could not be started: it is not installed or not on the PATH/],
	"control config on stderr": [{ script: "process.stdin.on('data', text => process.stderr.write(text)).on('end', () => { process.exitCode = 1; })" }, /\[control config\]|exited with code 1/],
};

function healthy(command) {
	if (command.includes("run-lua:")) return 'run-lua:{"ok":true,"value":{"tick":5}}';
	if (command.includes("get_module_build_id")) return JSON.stringify({ version: "1.0.0", buildId: BUILD });
	if (command.includes("connected_players")) {
		return JSON.stringify({ count: 0, players: {}, paused: false, tick: 5, version: "1.0.0", locks: {}, ships: {},
			work: { locked_platforms: 0, async_jobs: 0, import_sessions: 0, destination_holds: 0, latch_rearm_jobs: 0, surface_export_pending_arrivals: 0 } });
	}
	return "pong";
}

const printing = text => ({ script: `process.stdout.write(${JSON.stringify(text)})` });
const start = (run, { program = process.execPath, script }, options) => run(program, script === undefined ? [] : ["-e", script], options);

// Alpha answers, and the child decides what happens to Beta or to the instance list.
function cluster(child, failing = "Beta", limitMs = 60_000) {
	const docker = run => (program, args, options) => {
		if (args.includes("list")) return failing === "list" ? start(run, child(""), options) : LIST;
		const [target, command] = args.slice(args.indexOf("send-rcon") + 1);
		return target === "1" ? healthy(command) : start(run, child(command), options);
	};
	const read = () => JSON.stringify({ contract: { url: "https://controller.example/", token: TOKEN } });
	return (name, fn) => withCluster(name, fn, { exec: docker(execFileBlocking), execAsync: docker(execFileAsync), read, requestTimeoutMs: limitMs, readTimeoutMs: limitMs });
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
	const all = text.out + text.err;
	assert.notEqual(all.trim(), "", "no call is silent");
	assert.doesNotMatch(all, NEVER_SHOWN);
	return { code, all, ...text };
}

for (const [name, [call, answered, empty, broken, failed, unlisted]] of Object.entries(TOOLS)) {
	test(`${name}: an answer, an empty answer and an answer that is no JSON`, async () => {
		const answer = await outcome(call, cluster(command => printing(healthy(command))));
		assert.equal(answer.code, answered, answer.all);
		assert.notEqual(answer.out.trim(), "");
		const nothing = await outcome(call, cluster(() => printing("")));
		assert.equal(nothing.code, empty, nothing.all);
		assert.match(nothing.all, /Beta.*empty/);
		const text = await outcome(call, cluster(() => printing("{broken")));
		assert.equal(text.code, broken, text.all);
		assert.match(text.all, name === "ctl" ? /^\{broken\n$/ : /Beta.*\{broken/);
	});

	test(`${name}: every failure names the instance and the reason`, async () => {
		for (const [failure, [child, reason]] of Object.entries(FAILURES)) {
			const instance = await outcome(call, cluster(() => child, "Beta", child.limitMs));
			assert.equal(instance.code, failed, `${failure}: ${instance.all}`);
			const line = instance.all.split("\n").find(part => part.includes("Beta") && reason.test(part));
			assert.ok(line, `${failure}: ${instance.all}`);
			if (unlisted === undefined) continue;
			if (name !== "run-lua") assert.match(instance.out, /Alpha/, "the other instance's result is still shown");
			const list = await outcome(call, cluster(() => child, "list", child.limitMs));
			assert.equal(list.code, unlisted, `${failure}: ${list.all}`);
			assert.match(list.all, /contract.*clusterioctl instance list: /, failure);
			assert.match(list.all, reason, failure);
		}
	});
}

test("ctl: only a command that prints nothing at all has succeeded without output", async () => {
	const call = (args, script) => outcome((io, run) => ctl(["--write", ...args], { ...io, run }),
		(_, fn) => fn(createClusterTransport({ exec: (program, args, options) => start(execFileBlocking, { script }, options) })));
	const noise = "console.error('npm notice New version of npm available\\n(node:7) [DEP0040] DeprecationWarning: old\\n(Use `node --trace-deprecation ...` to show where the warning was created)');";
	const stop = await call(["instance", "stop", "Beta"], noise);
	assert.deepEqual([stop.code, stop.all], [0, "dev: clusterioctl instance stop Beta succeeded and printed nothing\n"]);
	assert.equal((await call(["instance", "send-rcon", "Beta", "/sc x()"], noise)).code, 3);
	const help = await call(["instance"], "console.error('clusterioctl instance\\n\\nInstance management\\n\\nOptions:\\n  --help  Show help')");
	assert.deepEqual([help.code, help.all], [1, "dev: clusterioctl instance: exited with code 0 without a result; it had printed: clusterioctl instance Instance management Options: --help Show help\n"]);
});

test("ctl: send-rcon is refused with --output, which would wrap an empty reply in JSON", async () => {
	for (const args of [["Beta", "/sc x()", "--output", "json"], ["--output", "json", "Beta", "/sc x()"], ["Beta", "/sc x()", "--output=wire"]]) {
		const { code, err } = await outcome((io, run) => ctl(["--write", "instance", "send-rcon", ...args], { ...io, run }), () => assert.fail("reached the cluster"));
		assert.equal(code, 2);
		assert.match(err, /^Refusing --output with send-rcon, nothing was sent/);
	}
});

for (const name of ["online-players", "online-players --require-idle", "loaded-build"]) {
	test(`${name}: all instances are asked at the same time and listed in the order of the instance list`, async () => {
		const names = ["Alpha", "Beta", "Gamma"];
		const waiting = [];
		const ctlAsync = (...args) => args[1] === "list" ? Promise.resolve(JSON.stringify(names.map((instance, index) => ({ name: instance, id: index + 1, status: "running" }))))
			: new Promise(resolve => {
				waiting.push(() => resolve(healthy(args[3])));
				if (waiting.length === names.length) for (const answer of waiting.reverse()) answer();
			});
		const { code, out } = await outcome(TOOLS[name][0], (_, fn) => fn({ ctlAsync }));
		assert.equal(code, 0, "each read waits until all have started");
		assert.deepEqual(names.map(instance => out.indexOf(instance)).toSorted((a, b) => a - b), names.map(instance => out.indexOf(instance)));
	});
}

test("read-cluster-logs: every unread source names the reason and the other sources are still read", async () => {
	const lines = printing("error in a log\n");
	const call = (io, child, unread) => readClusterLogs([], { ...io, timeout: 60_000,
		spawnProcess: (program, args, options) => start(spawn, unread === "logs" && args.includes("logs") ? child : lines, options),
		cluster: { ...createClusterTransport({ exec: (program, args, options) => start(execFileBlocking, child, options), requestTimeoutMs: child.limitMs }),
			instanceDir: () => "/instance", ...(unread !== "list" && { ctl: () => "Alpha | running" }) } });
	const answer = await outcome(call, lines);
	assert.equal(answer.code, 0, answer.all);
	for (const [failure, [child, reason]] of Object.entries(FAILURES)) {
		if (failure === "control config on stderr") continue; // Reads of the logs are never given the config.
		for (const unread of ["logs", "list"]) {
			if (failure === "time limit" && unread === "logs") continue; // cluster-log-stream.test.mjs has this one.
			if (failure === "exit 0 with only stderr" && unread === "logs") continue; // That is a container that logs to stderr.
			const { code, all } = await outcome(call, child, unread);
			assert.equal(code, 1, `${failure}: ${all}`);
			const [, section] = all.split(unread === "logs" ? "\nController stdout\n" : "\nInstance status\n");
			const line = section.split("\n\n")[0].split("\n").find(part => /^Read failed: .*Search is incomplete\.$/.test(part));
			assert.match(line ?? all, reason, failure);
			assert.match(all, /error in a log/);
		}
	}
	const empty = await outcome(call, printing(""), "list");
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
