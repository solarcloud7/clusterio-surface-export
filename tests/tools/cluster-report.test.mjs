import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
	attentionFindings, classifyLine, collectReport, factorioLevel, groupProblems, parseArgs, parseContainers,
	parseDuration, renderReport,
} from "../../tools/clusterio/cluster-report.mjs";
import { streamLines } from "../../tools/shared/line-stream.mjs";

test("durations accept s/m/h/d and all, and refuse anything else", () => {
	assert.equal(parseDuration("90s"), 90_000);
	assert.equal(parseDuration("15m"), 900_000);
	assert.equal(parseDuration("2h"), 7_200_000);
	assert.equal(parseDuration("1d"), 86_400_000);
	assert.equal(parseDuration("all"), 0);
	assert.throws(() => parseDuration("15"), /--since takes/);
	assert.throws(() => parseDuration("soon"), /--since takes/);
});

test("arguments are bounded and unknown flags are refused", () => {
	const options = parseArgs(["--since", "1h", "--lines", "5", "--scan-lines", "500", "--tail", "0", "--json", "--out", "report.txt"]);
	assert.deepEqual({ ...options }, { since: "1h", lines: 5, scanLines: 500, tail: 0, json: true, out: "report.txt", windowMs: 3_600_000 });
	assert.throws(() => parseArgs(["--lines", "0"]), /--lines must be an integer/);
	assert.throws(() => parseArgs(["--scan-lines", "50"]), /--scan-lines must be an integer/);
	assert.throws(() => parseArgs(["--since"]), /needs a value/);
	assert.throws(() => parseArgs(["--grep", "x"]), /Unknown argument/);
});

test("structured records are classified by level, window and redacted message", () => {
	const record = (level, minute, extra = {}) => JSON.stringify({ level, message: `m ${level}`, timestamp: `2026-01-01T00:${minute}:00.000Z`, ...extra });
	const cutoffMs = Date.parse("2026-01-01T00:10:00.000Z");
	assert.deepEqual(classifyLine(record("info", "20"), { cutoffMs }), { scanned: true });
	assert.deepEqual(classifyLine(record("error", "05"), { cutoffMs }), { scanned: false });
	const problem = classifyLine(record("error", "20", { plugin: "surface_export", instance_name: "Dev One", message: "failed token=abc123" }), { cutoffMs }).problem;
	assert.equal(problem.level, "error");
	assert.equal(problem.who, "surface_export Dev One");
	assert.equal(problem.time, "2026-01-01T00:20:00.000Z");
	assert.ok(!problem.message.includes("abc123"));
	assert.equal(classifyLine(record("warn", "20"), { cutoffMs: 0 }).problem.level, "warn");
	assert.equal(classifyLine("", {}), undefined);
	assert.equal(classifyLine("==> /clusterio/logs/host/host-2026-01-01.log <==", {}), undefined);
});

test("container stdout skips mirrored cluster-log records and reads plain script lines", () => {
	const mirrored = `[cluster-log] ${JSON.stringify({ level: "error", message: "already in the file log", timestamp: "2026-01-01T00:00:00.000Z" })}`;
	assert.deepEqual(classifyLine(mirrored, {}), { scanned: false });
	assert.equal(classifyLine(mirrored, { structuredOnly: true }).problem.level, "error");
	assert.equal(classifyLine("      ERROR: instance assign 'Dev One' -> host 1 failed (exit 1)", {}).problem.level, "error");
	assert.equal(classifyLine("WARNING: instance seeding reported failures — see the ERROR lines above.", {}).problem.level, "warn");
	assert.equal(classifyLine("[error] Error running command: No host named 1", {}).problem.level, "error");
	assert.deepEqual(classifyLine("Seeding complete.", {}), { scanned: true });
	assert.deepEqual(classifyLine("plain text in a structured file", { structuredOnly: true }), { scanned: false });
});

test("Factorio warnings are not counted as errors", () => {
	assert.equal(factorioLevel("   1.623 Warning ServerMultiplayerManager.cpp:655: Determining own address has failed."), "warn");
	assert.equal(factorioLevel("  12.000 Error MainLoop.cpp:1: Exception at tick 5"), "error");
});

test("Factorio script lines that merely count failures are not problems", async () => {
	const { stream } = fakeDocker({
		"ps -a": { lines: ["surface-export-controller", "surface-export-host-1"] },
		"inspect": { lines: [
			"/surface-export-controller|running|healthy|0|2026-01-01T00:00:00.1Z|img:1",
			"/surface-export-host-1|running|healthy|0|2026-01-01T00:00:00.1Z|img:1",
		] },
		".seed-complete": { lines: ["complete"] },
		"instance.json": { lines: ["/clusterio/data/instances/Dev One/instance.json\t{\"instance.id\": 11}"] },
		"factorio-current.log": { lines: [
			" 100.000 Script @__level__/modules/surface_export/import_phases/tile_restoration.lua:103: Tile placement result: placed=12339, failed=0",
			" 100.100 Script @__level__/modules/surface_export/core/import-pipeline.lua:694: [Import] Beacon pre-placement: 1 placed, 0 failed",
			" 100.200 Info AppManager.cpp:316: Saving finished",
			" 101.000 Warning ServerMultiplayerManager.cpp:655: Determining own address has failed.",
			" 102.000 Error ServerMultiplayerManager.cpp:91: MultiplayerManager failed: desync",
		] },
	});
	const report = await collectReport(parseArgs(["--since", "all"]), { stream, now: 0 });
	const log = report.sources.find(source => source.label.includes("Factorio log"));
	assert.deepEqual(log.counts, { fatal: 0, error: 1, warn: 1 });
	assert.equal(log.scanned, 5);
});

test("repeated messages collapse into one group with a count and a time range", () => {
	const problems = [
		{ level: "warn", who: "p", message: "retry 1 of instance 100", time: "2026-01-01T00:00:01.000Z" },
		{ level: "warn", who: "p", message: "retry 2 of instance 100", time: "2026-01-01T00:00:02.000Z" },
		{ level: "error", who: "p", message: "retry 3 of instance 100", time: "2026-01-01T00:00:03.000Z" },
		{ level: "warn", who: "q", message: "other", time: undefined },
	];
	const { groups, counts, hiddenGroups } = groupProblems(problems, 10);
	assert.equal(groups.length, 3);
	assert.deepEqual({ count: groups[0].count, first: groups[0].first, last: groups[0].last, message: groups[0].message },
		{ count: 2, first: "2026-01-01T00:00:01.000Z", last: "2026-01-01T00:00:02.000Z", message: "retry 2 of instance 100" });
	assert.deepEqual(counts, { fatal: 0, error: 1, warn: 3 });
	assert.equal(hiddenGroups, 0);
	const limited = groupProblems(problems, 1);
	assert.equal(limited.groups.length, 1);
	assert.equal(limited.groups[0].message, "other");
	assert.equal(limited.hiddenGroups, 2);
	assert.deepEqual(limited.counts, { fatal: 0, error: 1, warn: 3 });
});

test("container inspect lines parse in numeric name order", () => {
	const containers = parseContainers([
		"/surface-export-host-10|running|healthy|0|2026-01-01T00:00:00.1Z|img:1",
		"/surface-export-host-2|exited||3|2026-01-01T00:00:00.1Z|img:1",
		"/surface-export-controller|running|starting|0|2026-01-01T00:00:00.1Z|img:1",
	].join("\n"));
	assert.deepEqual(containers.map(container => container.name), ["surface-export-controller", "surface-export-host-2", "surface-export-host-10"]);
	assert.deepEqual(containers[1], { name: "surface-export-host-2", state: "exited", health: "none", restarts: 3, startedAt: "2026-01-01T00:00:00.1Z", image: "img:1" });
});

test("attention names unhealthy containers, incomplete seeding, duplicate and unassigned instances and unread sources", () => {
	const findings = attentionFindings({
		containers: [
			{ name: "surface-export-controller", state: "running", health: "starting", restarts: 0 },
			{ name: "surface-export-host-1", state: "exited", health: "none", restarts: 2 },
		],
		seedComplete: false,
		instances: [
			{ name: "Dev One", id: "1", assignedHost: "1", status: "running" },
			{ name: "Dev One", id: "2", assignedHost: "", status: "unassigned" },
			{ name: "Dev Two", id: "3", assignedHost: "2", status: "stopped" },
		],
		sources: [{ label: "Host list", failure: "exited 1" }, { label: "ok" }],
	});
	assert.deepEqual(findings, [
		"surface-export-controller health is starting",
		"surface-export-host-1 is exited",
		"surface-export-host-1 restarted 2 time(s)",
		"seeding is incomplete (/clusterio/data/.seed-complete is absent); the next controller start retries it",
		"2 instances are named \"Dev One\" (ids 1, 2)",
		"instance \"Dev One\" (id 2) is not assigned to a host",
		"instance \"Dev Two\" (id 3) is stopped",
		"Host list could not be read: exited 1",
	]);
	assert.deepEqual(attentionFindings({ containers: [], seedComplete: undefined, instances: undefined, sources: [] }),
		["surface-export-controller does not exist"]);
});

function fakeDocker(responses) {
	const calls = [];
	const stream = async (_command, args, onLine) => {
		calls.push(args);
		const key = Object.keys(responses).find(candidate => args.join(" ").includes(candidate));
		const response = key ? responses[key] : { lines: [] };
		for (const line of response.lines ?? []) onLine(line);
		return { status: response.failure ? 1 : 0, signal: null, dropped: 0, failure: response.failure };
	};
	return { stream, calls };
}

test("a full report reads every source, flags findings and stays complete", async () => {
	const now = Date.parse("2026-01-01T01:00:00.000Z");
	const log = (level, message, minute) => JSON.stringify({ level, message, timestamp: `2026-01-01T00:${minute}:00.000Z`, plugin: "surface_export" });
	const { stream, calls } = fakeDocker({
		"ps -a": { lines: ["surface-export-controller", "surface-export-host-1", "atlas-controller"] },
		"inspect": { lines: [
			"/surface-export-controller|running|healthy|0|2026-01-01T00:00:00.1Z|img:1",
			"/surface-export-host-1|running|healthy|0|2026-01-01T00:00:00.1Z|img:1",
		] },
		".seed-complete": { lines: ["absent"] },
		"instance list": { lines: [
			"name | id | assignedHost | status",
			"Dev One | 11 | 1 | running",
			"Dev One | 12 |  | unassigned",
		] },
		"host list": { lines: ["name | id | connected", "clusterio-host-1 | 1 | true"] },
		"cluster-*.log": { lines: [log("error", "transfer 7 failed", "50"), log("error", "transfer 8 failed", "55"), log("error", "too old", "05"), log("info", "fine", "58")] },
		"host-*.log": { lines: [log("warn", "slow", "59")] },
		"logs surface-export-controller": { lines: ["ERROR: instance assign failed", `[cluster-log] ${log("error", "mirror", "59")}`] },
		"logs surface-export-host-1": { lines: ["Started host"] },
		"instance.json": { lines: ["/clusterio/data/instances/Dev One/instance.json\t{\"instance.id\": 11}"] },
		"factorio-current.log": { lines: ["   1.000 Info Main.cpp:1: start", "   2.000 Error Main.cpp:2: token=hunter2 crashed", "   3.000 Info Main.cpp:3: tail"] },
	});
	const report = await collectReport(parseArgs(["--since", "30m", "--tail", "2"]), { stream, now });
	assert.equal(report.complete, true);
	assert.equal(report.seedComplete, false);
	assert.deepEqual(report.totals, { fatal: 0, error: 4, warn: 1 });
	assert.ok(!calls.some(args => args.includes("atlas-controller")));
	const controllerLog = report.sources.find(source => source.label === "Controller Clusterio log");
	assert.deepEqual(controllerLog.groups.map(group => [group.count, group.message]), [[2, "transfer 8 failed"]]);
	const stdout = report.sources.find(source => source.label === "surface-export-controller stdout");
	assert.deepEqual(stdout.groups.map(group => group.message), ["ERROR: instance assign failed"]);
	assert.deepEqual(report.factorio[0].tail.map(line => line.trim()), ["2.000 Error Main.cpp:2: token=[REDACTED] crashed", "3.000 Info Main.cpp:3: tail"]);
	assert.ok(report.attention.some(finding => finding.startsWith("seeding is incomplete")));
	assert.ok(report.attention.includes("2 instances are named \"Dev One\" (ids 11, 12)"));
	const text = renderReport(report);
	assert.match(text, /ATTENTION \(3\)/);
	assert.match(text, /x2 {4}error 00:50:00–00:55:00 \[surface_export\] transfer 8 failed/);
	assert.match(text, /Every source was read/);
	assert.ok(!text.includes("hunter2"));
});

test("an unreadable source makes the report incomplete instead of looking clean", async () => {
	const { stream } = fakeDocker({
		"ps -a": { lines: ["surface-export-controller"] },
		"inspect": { lines: ["/surface-export-controller|running|healthy|0|2026-01-01T00:00:00.1Z|img:1"] },
		".seed-complete": { lines: ["complete"] },
		"instance list": { lines: ["Error: connect ECONNREFUSED"], failure: "exited 1" },
		"cluster-*.log": { lines: ["tail: cannot open"], failure: "exited 1" },
	});
	const report = await collectReport(parseArgs([]), { stream, now: 0 });
	assert.equal(report.complete, false);
	assert.ok(report.attention.includes("Instance list could not be read: exited 1"));
	assert.match(report.sources.find(source => source.label === "Controller Clusterio log").failure, /^exited 1 \(tail: cannot open\)$/);
	assert.match(renderReport(report), /READ FAILED — exited 1/);
	assert.match(renderReport(report), /INCOMPLETE: at least one source could not be read/);
});

test("a host without instance directories is complete; an unreadable instance.json is one failed source", async () => {
	const base = {
		"ps -a": { lines: ["surface-export-controller", "surface-export-host-1", "surface-export-host-2"] },
		"inspect": { lines: ["controller", "host-1", "host-2"].map(name => `/surface-export-${name}|running|healthy|0|2026-01-01T00:00:00.1Z|img:1`) },
		".seed-complete": { lines: ["complete"] },
		"cluster-*.log": { lines: [JSON.stringify({ level: "error", message: "kept", timestamp: "2026-01-01T00:00:00.000Z" })] },
	};
	const empty = fakeDocker({ ...base, "instance.json": { lines: [] } });
	const clean = await collectReport(parseArgs(["--since", "all"]), { stream: empty.stream, now: 0 });
	assert.equal(clean.complete, true);
	assert.deepEqual(clean.factorio, []);
	assert.ok(empty.calls.filter(args => args.join(" ").includes("instance.json")).every(args => args.at(-1).endsWith("; true")));
	const broken = fakeDocker({ ...base, "instance.json": { lines: ["/clusterio/data/instances/Dev One/instance.json\t{truncated"] } });
	const report = await collectReport(parseArgs(["--since", "all"]), { stream: broken.stream, now: 0 });
	assert.equal(report.complete, false);
	assert.match(report.sources.find(source => source.label === "surface-export-host-1 instance directories").failure, /instance\.json is not readable JSON/);
	assert.deepEqual(report.sources.find(source => source.label === "Controller Clusterio log").counts, { fatal: 0, error: 1, warn: 0 });
	assert.equal(report.containers.length, 3);
});

test("stopped containers are reported and not read", async () => {
	const { stream, calls } = fakeDocker({
		"ps -a": { lines: ["surface-export-controller", "surface-export-host-1"] },
		"inspect": { lines: [
			"/surface-export-controller|exited||0|2026-01-01T00:00:00.1Z|img:1",
			"/surface-export-host-1|exited||0|2026-01-01T00:00:00.1Z|img:1",
		] },
	});
	const report = await collectReport(parseArgs([]), { stream, now: 0 });
	assert.deepEqual(report.attention, ["surface-export-controller is exited", "surface-export-host-1 is exited"]);
	assert.equal(calls.length, 2);
	assert.equal(report.complete, true);
});

test("a command that outlives its limit is killed and reported as a failure", async () => {
	const spawnProcess = () => {
		const child = new EventEmitter();
		child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
		child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
		child.kill = signal => setImmediate(() => child.emit("close", null, signal));
		return child;
	};
	const result = await streamLines("docker", ["logs"], () => {}, { timeout: 20, spawnProcess });
	assert.equal(result.failure, "timed out after 20 ms");
});
