// requires: Docker and the surface-export-controller and host containers; arguments are a case-insensitive filter pattern, a match count per source (1-200) and a scan window per log file (200-100000)
// produces: the newest matching lines from the controller and host plugin logs and controller stdout, each host's Factorio log tail and the controller's instance list; exit 1 when a source could not be read
// does not: search records older than the scan window, pass the filter through a shell, or change cluster state
// Implementation of check-cluster-logs.ps1. User filters never enter a shell command.
import { pathToFileURL } from "node:url";
import { developmentCluster, HOSTS } from "../shared/cluster-transport.mjs";
import { diagnosticLine } from "../shared/diagnostics.mjs";
import { streamLines } from "../shared/line-stream.mjs";

export async function readCommandLines(command, args, { pattern = /./, lines = 30, timeout = 15000, spawnProcess } = {}) {
	const matches = [];
	const accept = line => {
		const diagnostic = diagnosticLine(line, 64 * 1024);
		pattern.lastIndex = 0;
		if (diagnostic && pattern.test(diagnostic)) {
			matches.push(diagnostic.slice(0, 800));
			if (matches.length > lines) matches.shift();
		}
	};
	const { status, signal, error, failure, dropped } = await streamLines(command, args, accept, { timeout, spawnProcess });
	return { status, signal, error, failure, matches, dropped };
}

export async function main(args = process.argv.slice(2)) {
	const filter = new RegExp(args[0] || "error|transfer|import|export|validation", "i");
	const lines = Number(args[1] || 30), scanLines = Number(args[2] || 20000);
	if (!Number.isInteger(scanLines) || scanLines < 200 || scanLines > 100000) throw new Error("ScanLines must be an integer from 200 to 100000");
	if (!Number.isInteger(lines) || lines < 1 || lines > 200) throw new Error("Lines must be an integer from 1 to 200");
	async function read(label, commandArgs, pattern = filter) {
		console.log(`\n${label}`);
		const result = await readCommandLines("docker", commandArgs, { pattern, lines });
		for (const line of result.matches) console.log(line);
		if (result.dropped) console.log(`Skipped ${result.dropped} oversized log records (over 65,536 characters per record).`);
		if (result.failure) {
			console.log(diagnosticLine(`Read failed: docker ${result.failure}. Search is incomplete.`));
			process.exitCode = 1;
		} else if (!result.matches.length) console.log("No matching records in the scanned window; older records were not searched.");
	}
	console.log(`Bounded search: last ${scanLines} raw lines per log file; showing up to ${lines} matches per source. Use -ScanLines to widen the window.`);
	await read("Controller plugin log", ["exec", "surface-export-controller", "sh", "-c", `tail -n ${scanLines} /clusterio/logs/cluster/cluster-*.log`]);
	await read("Controller stdout", ["logs", "surface-export-controller", "--tail", String(scanLines)]);
	for (const [host, { container }] of Object.entries(HOSTS)) {
		await read(`Host ${host} plugin log`, ["exec", container, "sh", "-c", `tail -n ${scanLines} /clusterio/logs/host/host-*.log`]);
		let instanceDir;
		try { instanceDir = developmentCluster.instanceDir(host); }
		catch (error) {
			console.log(`\nHost ${host} Factorio log`);
			console.log(diagnosticLine(`Instance directory unresolved: ${error.message}. Search is incomplete.`));
			process.exitCode = 1;
			continue;
		}
		await read(`Host ${host} Factorio log`, ["exec", container, "tail", "-n", String(lines),
			`${instanceDir}/factorio-current.log`], /./);
	}
	await read("Instance status", ["exec", "surface-export-controller", "npx", "clusterioctl", "--config",
		"/clusterio/tokens/config-control.json", "--log-level", "error", "instance", "list"], /./);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
