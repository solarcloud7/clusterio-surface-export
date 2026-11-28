#!/usr/bin/env node
// cluster-report — one command for the development cluster's state and recent problems
// requires: Docker; the surface-export-controller and surface-export-host-N containers (stopped ones are reported,
//           not read)
// produces: container state, health, restart count and image; whether seeding completed; the controller's instance
//           and host lists; warn/error/fatal records from the controller and host Clusterio logs inside the time
//           window, grouped by repeated message with counts and first/last times; warning and error lines from each
//           container's own stdout; problem lines and the last lines of every instance's factorio-current.log;
//           findings that need attention (unhealthy containers, incomplete seeding, duplicate or unassigned
//           instances); exit 0 when every source was read, 1 when any source could not be read; --json for the
//           same data as one object, --out to also write the report to a file
// does not: change cluster state, read another cluster's containers, search older than --scan-lines raw lines per
//           file, apply the time window to Factorio logs (their timestamps are seconds since process start), print
//           credentials, or prove that nothing happened when a bounded window is empty
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { INSTANCE_DIRS_SCRIPT, parseInstanceDirs, parseInstanceList } from "../shared/cluster-instances.mjs";
import { redactDiagnostic } from "../shared/diagnostics.mjs";
import { lineCollector } from "./read-cluster-logs.mjs";

export const CONTAINER_FILTER = "name=^surface-export-(controller|host-[0-9]+)$";
const CONTROLLER = "surface-export-controller";
const CTL_CONFIG = "/clusterio/tokens/config-control.json";
const PROBLEM_LEVELS = new Set(["fatal", "error", "warn"]);
const LEVEL_ORDER = ["fatal", "error", "warn"];
const PLAIN_PROBLEM = /\b(?:ERROR|WARNING|FATAL)\b|^\s*\[(?:error|warn|fatal)\]|npm ERR!|Unhandled|UnhandledPromiseRejection/;
const FACTORIO_PROBLEM = /^\s*[\d.]+\s+(?:Error|Warning)\b|desync|crashed|non-recoverable|Unexpected error/;
const INSPECT_FORMAT = "{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}"
	+ "|{{.RestartCount}}|{{.State.StartedAt}}|{{.Config.Image}}";

export function parseDuration(value) {
	const text = String(value).trim().toLowerCase();
	if (text === "all" || text === "0") return 0;
	const match = /^(\d+)(s|m|h|d)$/.exec(text);
	if (!match) throw new Error(`--since takes a number with s, m, h or d (for example 15m), or "all"; got ${JSON.stringify(value)}`);
	return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]];
}

export function parseArgs(args) {
	const options = { since: "15m", lines: 20, scanLines: 20000, tail: 5, json: false, out: undefined };
	const integer = (flag, value, min, max) => {
		const number = Number(value);
		if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${flag} must be an integer from ${min} to ${max}`);
		return number;
	};
	for (let index = 0; index < args.length; index++) {
		const flag = args[index];
		const value = () => {
			if (index + 1 >= args.length) throw new Error(`${flag} needs a value`);
			return args[++index];
		};
		if (flag === "--since") options.since = value();
		else if (flag === "--lines") options.lines = integer(flag, value(), 1, 500);
		else if (flag === "--scan-lines") options.scanLines = integer(flag, value(), 200, 200000);
		else if (flag === "--tail") options.tail = integer(flag, value(), 0, 200);
		else if (flag === "--out") options.out = value();
		else if (flag === "--json") options.json = true;
		else throw new Error(`Unknown argument ${flag}. Usage: cluster-report.mjs [--since 15m|all] [--lines 20] [--scan-lines 20000] [--tail 5] [--out <file>] [--json]`);
	}
	options.windowMs = parseDuration(options.since);
	return options;
}

export function classifyLine(raw, { cutoffMs = 0, structuredOnly = false, plainPattern = PLAIN_PROBLEM } = {}) {
	const mirrored = /^\[cluster-log\]\s*/.test(raw);
	const text = String(raw).replace(/^\[cluster-log\]\s*/, "");
	if (!text.trim() || /^==> .* <==$/.test(text)) return undefined;
	let record;
	if (text.startsWith("{")) {
		try { record = JSON.parse(text); }
		catch (error) { if (!(error instanceof SyntaxError)) throw error; }
	}
	if (record && typeof record === "object" && !Array.isArray(record) && typeof record.level === "string") {
		const time = Date.parse(record.timestamp);
		const inWindow = !cutoffMs || !Number.isFinite(time) || time >= cutoffMs;
		if (!inWindow) return { scanned: false };
		if (mirrored && !structuredOnly) return { scanned: false };
		if (!PROBLEM_LEVELS.has(record.level)) return { scanned: true };
		const who = [record.plugin, record.instance_name ?? record.instance_id].filter(value => value !== undefined).join(" ");
		return { scanned: true, problem: {
			level: record.level, who, time: Number.isFinite(time) ? record.timestamp : undefined,
			message: redactDiagnostic(String(record.message ?? "")).replace(/[\r\n]+/g, " ").slice(0, 400),
		} };
	}
	if (structuredOnly) return { scanned: false };
	if (!plainPattern.test(text)) return { scanned: true };
	return { scanned: true, problem: {
		level: /^\s*(?:WARNING\b|\[warn\])/.test(text) ? "warn"
			: /\b(?:ERROR|FATAL)\b|\[(?:error|fatal)\]|npm ERR!|Unhandled/.test(text) ? "error" : "warn", who: "",
		time: undefined, message: redactDiagnostic(text).replace(/[\r\n]+/g, " ").trim().slice(0, 600),
	} };
}

export function factorioLevel(line) {
	return /^\s*[\d.]+\s+Warning\b/.test(line) ? "warn" : "error";
}

export function groupProblems(problems, limit) {
	const groups = new Map();
	for (const problem of problems) {
		const shape = problem.message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "#").replace(/\d+/g, "#");
		const key = `${problem.level}\u0000${problem.who}\u0000${shape}`;
		const group = groups.get(key);
		if (group) { group.count++; group.last = problem.time ?? group.last; group.message = problem.message; }
		else groups.set(key, { level: problem.level, who: problem.who, message: problem.message, count: 1, first: problem.time, last: problem.time });
	}
	const all = [...groups.values()];
	const counts = Object.fromEntries(LEVEL_ORDER.map(level => [level, problems.filter(problem => problem.level === level).length]));
	return { groups: limit && all.length > limit ? all.slice(-limit) : all, hiddenGroups: limit ? Math.max(0, all.length - limit) : 0, counts };
}

export function parseContainers(output) {
	return String(output).split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
		const [name, state, health, restarts, startedAt, image] = line.split("|");
		return { name: name.replace(/^\//, ""), state, health: health || "none", restarts: Number(restarts), startedAt, image };
	}).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
}

export function attentionFindings({ containers, seedComplete, instances, sources }) {
	const findings = [];
	if (!containers.some(container => container.name === CONTROLLER)) findings.push(`${CONTROLLER} does not exist`);
	for (const container of containers) {
		if (container.state !== "running") findings.push(`${container.name} is ${container.state}`);
		else if (container.health !== "healthy" && container.health !== "none") findings.push(`${container.name} health is ${container.health}`);
		if (container.restarts > 0) findings.push(`${container.name} restarted ${container.restarts} time(s)`);
	}
	if (seedComplete === false) findings.push("seeding is incomplete (/clusterio/data/.seed-complete is absent); the next controller start retries it");
	const byName = new Map();
	for (const instance of instances ?? []) byName.set(instance.name, [...(byName.get(instance.name) ?? []), instance]);
	for (const [name, rows] of byName) {
		if (rows.length > 1) findings.push(`${rows.length} instances are named ${JSON.stringify(name)} (ids ${rows.map(row => row.id).join(", ")})`);
	}
	for (const instance of instances ?? []) {
		if (!instance.assignedHost) findings.push(`instance ${JSON.stringify(instance.name)} (id ${instance.id}) is not assigned to a host`);
		else if (instance.status && instance.status !== "running") findings.push(`instance ${JSON.stringify(instance.name)} (id ${instance.id}) is ${instance.status}`);
	}
	for (const source of sources) {
		if (source.failure) findings.push(`${source.label} could not be read: ${source.failure}`);
	}
	return findings;
}

export async function streamLines(command, args, onLine, { timeout = 30_000, spawnProcess = spawn } = {}) {
	const stdout = lineCollector(onLine), stderr = lineCollector(onLine);
	const child = spawnProcess(command, args, { stdio: ["ignore", "pipe", "pipe"] });
	let timedOut = false, error;
	const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeout);
	timer.unref();
	child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
	child.stdout.on("data", chunk => stdout.push(chunk));
	child.stderr.on("data", chunk => stderr.push(chunk));
	child.on("error", cause => { error = cause.message; });
	const result = await new Promise(resolve => child.on("close", (status, signal) => {
		clearTimeout(timer);
		resolve({ status, signal });
	}));
	const dropped = stdout.finish() + stderr.finish();
	const failure = timedOut ? `timed out after ${timeout} ms` : error
		?? (result.status === 0 ? undefined : result.signal ? `terminated (${result.signal})` : `exited ${result.status}`);
	return { ...result, dropped, failure };
}


async function problemSource(label, args, { classify, lines, stream }) {
	const problems = [];
	let scanned = 0, lastError = "";
	const result = await stream("docker", args, raw => {
		const verdict = classify(raw);
		if (!verdict) return;
		if (verdict.scanned) scanned++;
		if (verdict.problem) problems.push(verdict.problem);
		else if (!verdict.scanned && !raw.startsWith("{") && !raw.startsWith("[cluster-log]")) lastError = raw;
	});
	return { label, scanned, dropped: result.dropped, ...groupProblems(problems, lines),
		failure: result.failure ? `${result.failure}${lastError ? ` (${redactDiagnostic(lastError).slice(0, 200)})` : ""}` : undefined };
}

export async function collectReport(options, { stream = streamLines, now = Date.now() } = {}) {
	const cutoffMs = options.windowMs ? now - options.windowMs : 0;
	const collect = async (args, extra) => {
		const lines = [];
		const result = await stream("docker", args, line => lines.push(line), extra);
		return { ...result, lines };
	};
	const listed = await collect(["ps", "-a", "--filter", CONTAINER_FILTER, "--format", "{{.Names}}"]);
	const names = listed.lines.map(line => line.trim()).filter(line => /^surface-export-/.test(line));
	const sources = [];
	if (listed.failure) sources.push({ label: "Container list", failure: listed.failure, groups: [], counts: {}, scanned: 0 });
	let containers = [];
	if (names.length) {
		const inspected = await collect(["inspect", "--format", INSPECT_FORMAT, ...names]);
		containers = parseContainers(inspected.lines.filter(line => line.includes("|")).join("\n"));
		if (inspected.failure) sources.push({ label: "Container inspect", failure: inspected.failure, groups: [], counts: {}, scanned: 0 });
	}
	const running = containers.filter(container => container.state === "running");
	const controllerUp = running.some(container => container.name === CONTROLLER);
	const hosts = running.filter(container => container.name !== CONTROLLER);

	let seedComplete, instanceTable = [], hostTable = [], instances;
	const jobs = [];
	if (controllerUp) {
		jobs.push(collect(["exec", CONTROLLER, "sh", "-c", "test -f /clusterio/data/.seed-complete && echo complete || echo absent"]).then(result => {
			if (result.failure) sources.push({ label: "Seeding marker", failure: result.failure, groups: [], counts: {}, scanned: 0 });
			else seedComplete = result.lines.some(line => line.trim() === "complete");
		}));
		const ctl = (label, command) => collect(["exec", CONTROLLER, "npx", "clusterioctl", "--log-level", "error",
			"--config", CTL_CONFIG, ...command], { timeout: 45_000 }).then(result => {
			if (result.failure) sources.push({ label, failure: result.failure, groups: [], counts: {}, scanned: 0 });
			return result.lines.filter(line => line.includes("|")).map(line => redactDiagnostic(line));
		});
		jobs.push(ctl("Instance list", ["instance", "list"]).then(lines => {
			instanceTable = lines;
			if (lines.length) instances = parseInstanceList(lines.join("\n"));
		}));
		jobs.push(ctl("Host list", ["host", "list"]).then(lines => { hostTable = lines; }));
		jobs.push(problemSource("Controller Clusterio log", ["exec", CONTROLLER, "sh", "-c",
			`tail -n ${options.scanLines} /clusterio/logs/cluster/cluster-*.log`],
		{ classify: raw => classifyLine(raw, { cutoffMs, structuredOnly: true }), lines: options.lines, stream }).then(source => sources.push(source)));
	}
	const sinceArgs = options.windowMs ? ["--since", `${Math.ceil(options.windowMs / 1000)}s`] : [];
	for (const container of running) {
		jobs.push(problemSource(`${container.name} stdout`, ["logs", container.name, "--tail", String(options.scanLines), ...sinceArgs],
			{ classify: raw => classifyLine(raw, { cutoffMs }), lines: options.lines, stream }).then(source => sources.push(source)));
	}
	const factorio = [];
	for (const host of hosts) {
		jobs.push(problemSource(`${host.name} Clusterio log`, ["exec", host.name, "sh", "-c",
			`tail -n ${options.scanLines} /clusterio/logs/host/host-*.log`],
		{ classify: raw => classifyLine(raw, { cutoffMs, structuredOnly: true }), lines: options.lines, stream }).then(source => sources.push(source)));
		jobs.push(collect(["exec", host.name, "sh", "-c", `${INSTANCE_DIRS_SCRIPT}; true`]).then(async result => {
			let entries, failure = result.failure;
			if (!failure) {
				try { entries = parseInstanceDirs(result.lines.join("\n")); }
				catch (error) { failure = redactDiagnostic(error.message).slice(0, 300); }
			}
			if (failure) {
				sources.push({ label: `${host.name} instance directories`, failure, groups: [], counts: {}, scanned: 0 });
				return;
			}
			for (const entry of entries) {
				const label = `${host.name} Factorio log ${entry.dir.split("/").at(-1)} (id ${entry.id})`;
				const tail = [];
				const source = await problemSource(label, ["exec", host.name, "tail", "-n", String(options.scanLines), `${entry.dir}/factorio-current.log`], {
					classify: raw => {
						const text = redactDiagnostic(raw).slice(0, 600);
						tail.push(text);
						if (tail.length > options.tail) tail.shift();
						if (!FACTORIO_PROBLEM.test(raw)) return { scanned: true };
						return { scanned: true, problem: { level: factorioLevel(raw), who: "", time: undefined, message: text.trim() } };
					}, lines: options.lines, stream,
				});
				sources.push(source);
				factorio.push({ label, tail });
			}
		}));
	}
	await Promise.all(jobs);
	sources.sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true }));
	factorio.sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true }));
	const totals = Object.fromEntries(LEVEL_ORDER.map(level => [level, sources.reduce((sum, source) => sum + (source.counts?.[level] ?? 0), 0)]));
	const attention = attentionFindings({ containers, seedComplete, instances, sources });
	return {
		generatedAt: new Date(now).toISOString(), window: options.windowMs ? options.since : "all", scanLines: options.scanLines,
		containers, seedComplete, instanceTable, hostTable, sources, factorio, totals, attention,
		complete: !sources.some(source => source.failure),
	};
}

export function renderReport(report) {
	const out = [];
	const clock = value => value ? String(value).slice(11, 19) : "";
	out.push(`Cluster report ${report.generatedAt} — window: ${report.window === "all" ? "everything scanned" : `last ${report.window}`}`
		+ ` (files: last ${report.scanLines} raw lines each; Factorio logs are not time-filtered)`);
	out.push("");
	out.push(report.attention.length ? `ATTENTION (${report.attention.length})` : "ATTENTION: nothing flagged");
	for (const finding of report.attention) out.push(`  ! ${finding}`);
	out.push("");
	out.push(`Problems in window: ${LEVEL_ORDER.map(level => `${report.totals[level]} ${level}`).join(", ")}`);
	out.push("");
	out.push("Containers");
	if (!report.containers.length) out.push("  none found for this deployment");
	for (const container of report.containers) {
		out.push(`  ${container.name.padEnd(28)} ${container.state} ${container.health}  restarts ${container.restarts}  started ${container.startedAt?.slice(0, 19)}Z  ${container.image}`);
	}
	out.push(`Seeding: ${report.seedComplete === undefined ? "unknown" : report.seedComplete ? "complete" : "INCOMPLETE"}`);
	out.push("");
	out.push("Instances");
	for (const line of report.instanceTable.length ? report.instanceTable : ["(not read)"]) out.push(`  ${line}`);
	out.push("Hosts");
	for (const line of report.hostTable.length ? report.hostTable : ["(not read)"]) out.push(`  ${line}`);
	for (const source of report.sources) {
		out.push("");
		const counted = LEVEL_ORDER.filter(level => source.counts?.[level]).map(level => `${source.counts[level]} ${level}`).join(", ");
		out.push(`== ${source.label}: ${source.failure ? `READ FAILED — ${source.failure}` : counted || "no problems"} (${source.scanned} lines in window)`);
		if (source.hiddenGroups) out.push(`   ${source.hiddenGroups} older distinct message(s) not shown; raise --lines`);
		if (source.dropped) out.push(`   skipped ${source.dropped} oversized record(s)`);
		for (const group of source.groups) {
			const times = group.first ? ` ${clock(group.first)}${group.count > 1 ? `–${clock(group.last)}` : ""}` : "";
			out.push(`   ${`x${group.count}`.padEnd(5)} ${group.level.padEnd(5)}${times}${group.who ? ` [${group.who}]` : ""} ${group.message}`);
		}
	}
	for (const entry of report.factorio) {
		if (!entry.tail.length) continue;
		out.push("");
		out.push(`-- last ${entry.tail.length} line(s): ${entry.label}`);
		for (const line of entry.tail) out.push(`   ${line}`);
	}
	out.push("");
	out.push(report.complete ? "Every source was read. An empty window does not prove nothing happened earlier."
		: "INCOMPLETE: at least one source could not be read; see READ FAILED above.");
	return out.join("\n");
}

export async function main(args = process.argv.slice(2)) {
	const options = parseArgs(args);
	const report = await collectReport(options);
	const text = options.json ? JSON.stringify(report, null, "\t") : renderReport(report);
	console.log(text);
	if (options.out) writeFileSync(options.out, `${text}\n`);
	process.exitCode = report.complete ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try { await main(); }
	catch (error) {
		console.error(error.message);
		process.exitCode = 2;
	}
}
