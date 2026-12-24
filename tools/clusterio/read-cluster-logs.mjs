// requires: Docker and the surface-export-controller and host containers; arguments are a case-insensitive filter pattern, a match count per source (1-200) and a scan window per log file (200-100000)
// produces: the newest matching lines from the controller and host plugin logs and controller stdout, each host's Factorio log tail and the controller's instance list; exit 1 when a source could not be read, with the reason beside it, 2 for usage with nothing read
// does not: search records older than the scan window, pass the filter through a shell, or change cluster state
// Implementation of check-cluster-logs.ps1. User filters never enter a shell command.
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { developmentCluster, failureReason, HOSTS, report } from "../shared/cluster-transport.mjs";
import { diagnosticLine } from "../shared/diagnostics.mjs";
import { streamLines } from "../shared/line-stream.mjs";

const DEFAULT_PATTERN = "error|transfer|import|export|validation";
const USAGE = `usage: node tools/clusterio/read-cluster-logs.mjs [pattern] [lines] [scan-lines]

Prints the newest lines of the development cluster's logs that match the case-insensitive pattern
(default ${DEFAULT_PATTERN}; write \\- for a dash at the start), at most
[lines] per source (1 to 200, default 30) from the last [scan-lines] raw lines of each log file
(200 to 100000, default 20000), then each Factorio log's tail and the instance list.
Exit 0 when every source was read; 1 when one could not be read; 2 for usage.`;

export function parseArgs(argv) {
	if (argv.includes("--help") || argv.includes("-h")) return { help: true };
	const unsupported = argv.find(arg => arg.startsWith("-")) ?? argv[3];
	if (unsupported !== undefined) throw new Error(`unsupported argument: ${unsupported}`);
	const filter = new RegExp(argv[0] || DEFAULT_PATTERN, "i");
	const lines = Number(argv[1] || 30), scanLines = Number(argv[2] || 20000);
	if (!Number.isInteger(scanLines) || scanLines < 200 || scanLines > 100000) throw new Error("ScanLines must be an integer from 200 to 100000");
	if (!Number.isInteger(lines) || lines < 1 || lines > 200) throw new Error("Lines must be an integer from 1 to 200");
	return { filter, lines, scanLines };
}

export async function readCommandLines(command, args, { pattern = /./, lines = 30, timeout = 15000, spawnProcess = spawn } = {}) {
	const matches = [];
	let last = "", stderr = "";
	const accept = line => {
		last = line;
		const diagnostic = diagnosticLine(line, 64 * 1024);
		pattern.lastIndex = 0;
		if (diagnostic && pattern.test(diagnostic)) {
			matches.push(diagnostic.slice(0, 800));
			if (matches.length > lines) matches.shift();
		}
	};
	const { status, signal, error, failure, dropped } = await streamLines(command, args, accept, { timeout, spawnProcess: (...call) => {
		const child = spawnProcess(...call);
		child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
		return child;
	} });
	const code = error === undefined ? undefined : error.startsWith("timed out") ? "ETIMEDOUT" : error.split(" ").at(-1);
	return { status, signal, error, matches, dropped, failure: failure && failureReason({ code, status, signal, stdout: last, stderr }, { timeout }) };
}

export async function main(argv, { out = process.stdout, err = process.stderr, cluster = developmentCluster, timeout, spawnProcess } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return report(err, `${USAGE}\n\n`, error, 2); }
	if (options.help) { out.write(`${USAGE}\n`); return 0; }
	const { filter, lines, scanLines } = options;
	let code = 0;
	const print = line => out.write(`${line}\n`);
	const unread = reason => { print(diagnosticLine(`Read failed: ${reason}. Search is incomplete.`)); return 1; };
	async function read(label, commandArgs, pattern = filter) {
		print(`\n${label}`);
		const result = await readCommandLines("docker", commandArgs, { pattern, lines, timeout, spawnProcess });
		for (const line of result.matches) print(line);
		if (result.dropped) print(`Skipped ${result.dropped} oversized log records (over 65,536 characters per record).`);
		if (result.failure) code = unread(result.failure);
		else if (!result.matches.length) print("No matching records in the scanned window; older records were not searched.");
	}
	print(`Bounded search: last ${scanLines} raw lines per log file; showing up to ${lines} matches per source. Use -ScanLines to widen the window.`);
	await read("Controller plugin log", ["exec", "surface-export-controller", "sh", "-c", `tail -n ${scanLines} /clusterio/logs/cluster/cluster-*.log`]);
	await read("Controller stdout", ["logs", "surface-export-controller", "--tail", String(scanLines)]);
	for (const [host, { container }] of Object.entries(HOSTS)) {
		await read(`Host ${host} plugin log`, ["exec", container, "sh", "-c", `tail -n ${scanLines} /clusterio/logs/host/host-*.log`]);
		let instanceDir;
		try { instanceDir = cluster.instanceDir(host); }
		catch (error) {
			print(`\nHost ${host} Factorio log`);
			code = unread(`instance directory unresolved: ${error.message}`);
			continue;
		}
		await read(`Host ${host} Factorio log`, ["exec", container, "tail", "-n", String(lines),
			`${instanceDir}/factorio-current.log`], /./);
	}
	print("\nInstance status");
	try { print(cluster.ctl("instance", "list").trim() || "clusterioctl instance list printed nothing."); }
	catch (error) { code = unread(error.message); }
	return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
