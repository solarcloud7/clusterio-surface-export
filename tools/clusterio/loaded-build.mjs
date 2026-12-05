#!/usr/bin/env node
// requires: Docker with the local development controller container, which runs clusterioctl for both modes; a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json); the same "instance send-rcon" that tools/clusterio/ctl.mjs gates behind --write (the probe only reads two remote interface members); for dev, the checkout named by the controller's compose working_dir label
// produces: per instance (by id, with its name) its status, the module version and build id the running game reports, the expected version and build, and a verdict: MATCH, MISMATCH, UNREADABLE, or REPORTED when nothing could be compared; exit 1 on any MISMATCH or UNREADABLE, 3 when something was only reported
// does not: wait for, start or restart instances, change game state, compare build ids on a remote cluster (no local build stamp describes it), or prove which saves or plugin code the hosts loaded
import { readFileSync } from "node:fs";
import path from "node:path";
import url from "node:url";
import { parseCtlJson } from "../shared/cluster-instances.mjs";
import { CONTROLLER } from "../shared/cluster-transport.mjs";
import { DEVELOPMENT, readRemoteCluster, withCluster } from "../shared/remote-cluster.mjs";

export const PROBE = "/sc local i=remote.interfaces['surface_export']; "
	+ "rcon.print(helpers.table_to_json({version=i and i.get_module_version and remote.call('surface_export','get_module_version'), "
	+ "buildId=i and i.get_module_build_id and remote.call('surface_export','get_module_build_id')}))";
export const PLUGIN_DIR = "docker/seed-data/external_plugins/surface_export";
export const REMOTE_PLUGINS_TIMEOUT_MS = 10_000;
const VERSION = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const BUILD_ID = /^[a-f0-9]{32}$/;
const WORKING_DIR = "{{index .Config.Labels \"com.docker.compose.project.working_dir\"}}";

const USAGE = `usage: node tools/clusterio/loaded-build.mjs [--cluster dev|<name>] [--json]

Reads the Surface Export module version and build id each instance's running game reports and compares
them with the expected build: for dev, module/build-id.lua and package.json in the checkout the cluster
runs from; for a remote cluster, the plugin version its controller serves (version only).
Instances are probed by id, so two instances with one name are told apart.
Exit 0 when every instance matches; 1 on any MISMATCH or UNREADABLE (or no instances);
3 when an instance was only reported because nothing could be compared; 2 for usage.`;

const firstLine = error => String(error?.stderr || error?.message || error).split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? String(error);

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, json: false, help: false };
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--help" || arg === "-h") options.help = true;
		else if (arg === "--json") options.json = true;
		else if (arg === "--cluster") {
			const value = argv[++index];
			if (!value || value.startsWith("-")) throw new Error("--cluster needs a value");
			options.cluster = value;
		} else throw new Error(`unsupported argument: ${arg}`);
	}
	return options;
}

export function parseProbeReply(text) {
	for (const line of String(text).split(/\r?\n/)) {
		if (!line.trimStart().startsWith("{")) continue;
		let record;
		try { record = JSON.parse(line); }
		catch (error) { if (error instanceof SyntaxError) continue; throw error; }
		if (typeof record?.version === "string" && VERSION.test(record.version)) {
			return { version: record.version, buildId: typeof record.buildId === "string" ? record.buildId : null };
		}
	}
	return null;
}

export function verdictFor(observed, expected) {
	if (observed.error) return { verdict: "UNREADABLE", detail: observed.error };
	if (expected.error) return { verdict: "UNREADABLE", detail: `expected build unknown: ${expected.error}` };
	const compared = [];
	const differences = [];
	if (expected.version) {
		compared.push("version");
		if (observed.version !== expected.version) differences.push(`version ${observed.version}, expected ${expected.version}`);
	}
	if (expected.buildId) {
		compared.push("build");
		if (observed.buildId !== expected.buildId) differences.push(`build ${observed.buildId ?? "none"}, expected ${expected.buildId}`);
	}
	if (!compared.length) return { verdict: "REPORTED", detail: `nothing to compare: ${expected.note ?? "no expected build"}` };
	if (differences.length) return { verdict: "MISMATCH", detail: differences.join("; ") };
	return { verdict: "MATCH", detail: `${compared.join(" and ")} compared` };
}

export function developmentExpectation(transport, { read = readFileSync } = {}) {
	let checkout;
	try { checkout = String(transport.docker(["inspect", CONTROLLER, "--format", WORKING_DIR])).trim(); }
	catch (error) { return { error: `cannot read ${CONTROLLER}'s compose working_dir label: ${firstLine(error)}` }; }
	if (!checkout || checkout === "<no value>") return { error: `${CONTROLLER} has no compose working_dir label, so the checkout it runs from is unknown` };
	const buildFile = path.join(checkout, PLUGIN_DIR, "module", "build-id.lua");
	const packageFile = path.join(checkout, PLUGIN_DIR, "package.json");
	let buildText, version;
	try {
		buildText = read(buildFile, "utf8");
		version = JSON.parse(read(packageFile, "utf8")).version;
	} catch (error) { return { checkout, error: `cannot read the expected build in ${checkout}: ${firstLine(error)}` }; }
	const buildId = buildText.match(/^return\s+"([^"]*)"/)?.[1];
	if (!buildId || !BUILD_ID.test(buildId)) return { checkout, error: `${buildFile} holds no deployed build stamp (${JSON.stringify(buildId ?? buildText.trim().slice(0, 60))})` };
	if (typeof version !== "string" || !VERSION.test(version)) return { checkout, error: `${packageFile} has no plugin version` };
	return { checkout, version, buildId, source: `${packageFile}, ${buildFile}` };
}

export async function remoteExpectation(cluster, { read = readRemoteCluster, fetchJson } = {}) {
	const get = fetchJson ?? (async target => {
		const response = await fetch(target, { signal: AbortSignal.timeout(REMOTE_PLUGINS_TIMEOUT_MS) });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return response.json();
	});
	let target;
	try {
		const base = new URL(read(cluster).url);
		base.username = "";
		base.password = "";
		target = new URL("api/plugins", base).href;
		const plugin = (await get(target)).find?.(entry => entry?.name === "surface_export");
		if (typeof plugin?.version !== "string" || !VERSION.test(plugin.version)) return { note: `${target} lists no surface_export version` };
		return { version: plugin.version, source: target };
	} catch (error) {
		return { note: `the controller's installed plugin version is unavailable (${target ?? "no controller URL"}: ${firstLine(error)})` };
	}
}

export async function probeLoadedBuilds(cluster, { run = withCluster, expectFor } = {}) {
	return run(cluster, async transport => {
		const expected = expectFor ? await expectFor(cluster, transport)
			: cluster === DEVELOPMENT ? developmentExpectation(transport) : await remoteExpectation(cluster);
		const rows = parseCtlJson(transport.ctl("instance", "list", "--output", "json"), "instance list");
		const instances = rows.map(row => {
			const id = Number.isSafeInteger(row?.id) ? row.id : null;
			const status = String(row?.status ?? "");
			let observed;
			if (id === null) observed = { error: `instance list row has no integer id (${JSON.stringify(row?.id)}), not probed` };
			else if (status !== "running") observed = { error: `instance ${status || "status unknown"}, not probed` };
			else {
				try {
					const reply = transport.ctl("instance", "send-rcon", String(id), PROBE);
					observed = parseProbeReply(reply) ?? { error: `no module version in the reply: ${String(reply).trim().slice(0, 160) || "(empty)"}` };
				} catch (error) { observed = { error: `RCON failed: ${firstLine(error)}` }; }
			}
			return { id, name: String(row?.name ?? ""), status, version: observed.version ?? null, buildId: observed.buildId ?? null, ...verdictFor(observed, expected) };
		});
		return { cluster, expected, instances };
	});
}

export function failed(report) {
	return !report.instances.length || report.instances.some(entry => entry.verdict === "MISMATCH" || entry.verdict === "UNREADABLE");
}

export function exitCode(report) {
	if (failed(report)) return 1;
	return report.instances.some(entry => entry.verdict === "REPORTED") ? 3 : 0;
}

function describe(report) {
	const { expected } = report;
	const lines = [expected.error ? `expected: unknown (${expected.error})`
		: expected.version ? `expected: version ${expected.version}${expected.buildId ? `, build ${expected.buildId}` : ""} (${expected.source})`
			: `expected: nothing to compare (${expected.note})`];
	if (!report.instances.length) lines.push("no instances are listed");
	for (const entry of report.instances) {
		lines.push(`${entry.verdict.padEnd(10)} ${entry.name} (id ${entry.id ?? "-"}) [${entry.status}] version ${entry.version ?? "-"}, build ${entry.buildId ?? "-"}: ${entry.detail}`);
	}
	return lines.join("\n");
}

function refuse(stream, text, code) {
	stream.write(`${text}\n`);
	return code;
}

export async function main(argv, { out = process.stdout, err = process.stderr, probe = probeLoadedBuilds } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return refuse(err, `${error.message}\n${USAGE}`, 2); }
	if (options.help) { out.write(`${USAGE}\n`); return 0; }
	let report;
	try { report = await probe(options.cluster); }
	catch (error) { return refuse(err, firstLine(error), 1); }
	const code = exitCode(report);
	out.write(options.json ? `${JSON.stringify({ ...report, ok: code === 0 }, null, 2)}\n` : `${describe(report)}\n`);
	return code;
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exitCode = await main(process.argv.slice(2));
}
