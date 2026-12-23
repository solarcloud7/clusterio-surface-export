#!/usr/bin/env node
// requires: docker with the controller and seeded host containers running; exactly two seeded hosts
//           with one instance each under docker/seed-data/hosts (source, then destination);
//           host logs under /clusterio/logs/host for the source-recovery refusal
// produces: exit 0 once both instances answer RCON with this checkout's module version and have finished
//           startup recovery, within a bounded time; --capture-world reads once without waiting, --snapshot <file>
//           saves the reading and --compare <file> fails when surfaces, platforms or players differ from a
//           saved one; --runtime, which the deploy scripts pass, is the default
// does not: check which save is loaded, sample tick advance (tools/clusterio/tick-liveness.mjs measures that),
//           or mutate any cluster state

import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { developmentCluster, HOSTS, lastLine } from "../shared/cluster-transport.mjs";
import { REPO_ROOT, seededInstances } from "../shared/seeded-instances.mjs";

const RCON_TIMEOUT_MS = 20_000;
const SEEDED = seededInstances();
if (SEEDED.length !== 2 || SEEDED[0].hostNumber === SEEDED[1].hostNumber) {
	throw new Error(`cluster-readiness assigns source/destination roles to exactly two seeded hosts with one instance each; seed-data names ${SEEDED.map(r => `${r.host}/${r.instance}`).join(", ")}`);
}
export const INSTANCE_ROLES = Object.freeze([
	Object.freeze({ host: SEEDED[0].hostNumber, instance: `host-${SEEDED[0].hostNumber}` }),
	Object.freeze({ host: SEEDED[1].hostNumber, instance: `host-${SEEDED[1].hostNumber}` }),
]);

const RECOVERY_REFUSED = "Source recovery startup refused";
const RECOVERY_STARTING = "Surface Export plugin initializing...";
const HOST_LOG_SCAN = "for f in $(ls /clusterio/logs/host/host-*.log 2>/dev/null | tail -n 2); do "
	+ `grep -aF -e '${RECOVERY_STARTING}' -e '${RECOVERY_REFUSED}' "$f"; done | tail -n 400`;

const PROBE_LUA = "/sc local s={} for _,x in pairs(game.surfaces) do s[#s+1]=x.name end "
	+ "local pl={} for _,f in pairs(game.forces) do for _,p in pairs(f.platforms or {}) do "
	+ "if p.valid then pl[#pl+1]=p.name end end end "
	+ "local pr={} local ps={} for _,p in pairs(game.players) do pr[#pr+1]=p.name "
	+ "ps[#ps+1]=p.name..':'..p.surface.name..':'..p.position.x..':'..p.position.y..':'..p.controller_type end "
	+ "rcon.print(helpers.table_to_json({surfaces=s,surfaceCount=#s,platforms=pl,platformCount=#pl,"
	+ "players=pr,playerStates=ps,playerCount=#pr,tick=game.tick,iface=(remote.interfaces['surface_export']~=nil),"
	+ "ready=(storage.source_recovery_ready==true),"
	+ "version=remote.interfaces.surface_export and remote.interfaces.surface_export.get_module_version "
	+ "and remote.call('surface_export','get_module_version')}))";

export function expectedModuleVersion() {
	const text = readFileSync(join(REPO_ROOT, "docker/seed-data/external_plugins/surface_export/module/version.lua"), "utf8");
	const match = text.match(/^return\s+"([^"]+)"/);
	if (!match) throw new Error("module/version.lua has no readable version marker");
	return match[1];
}

function recoveryCheck(probe) {
	if (probe?.recoveryRefusal) {
		return { ok: false, blocked: true, detail: `startup recovery refused, exports fail until repaired: ${probe.recoveryRefusal}` };
	}
	if (probe?.ready === true) return { ok: true, detail: "storage.source_recovery_ready is true" };
	return { ok: false, detail: "storage.source_recovery_ready is not true: startup recovery is still reconciling, "
		+ `or is blocked without a refusal in the host log${probe?.recoveryLogError ? ` (host log unreadable: ${probe.recoveryLogError})` : ""}` };
}

export function latestRecoveryRefusal(lines, instanceId) {
	let latest = null;
	for (const line of lines) {
		let record;
		try { record = JSON.parse(line); }
		catch (error) {
			if (error instanceof SyntaxError) continue;
			throw error;
		}
		if (String(record?.instance_id) !== String(instanceId) || typeof record.message !== "string") continue;
		if (record.message === RECOVERY_STARTING) latest = null;
		else if (record.message.startsWith(RECOVERY_REFUSED)) latest = `${record.timestamp ?? "(no timestamp)"} ${record.message}`;
	}
	return latest;
}

function readRecoveryRefusals(instances) {
	const refusals = {};
	for (const instance of instances) {
		const role = INSTANCE_ROLES.find(r => r.instance === instance);
		if (!role) continue;
		try {
			const raw = developmentCluster.docker(["exec", HOSTS[role.host].container, "sh", "-c", HOST_LOG_SCAN], { timeout: RCON_TIMEOUT_MS });
			refusals[instance] = { refusal: latestRecoveryRefusal(String(raw).split(/\r?\n/), developmentCluster.instance(role.host)) };
		} catch (error) {
			refusals[instance] = { error: String(error.stderr || error.message || error).split("\n").find(Boolean)?.slice(0, 200) ?? String(error) };
		}
	}
	return refusals;
}

export function probeReadiness(instances = INSTANCE_ROLES.map(r => r.instance), { rcon = probeCluster, logs = readRecoveryRefusals } = {}) {
	const probes = rcon(instances);
	const pending = instances.filter(instance => probes[instance] && !probes[instance].error && probes[instance].ready !== true);
	if (!pending.length) return probes;
	const refusals = logs(pending);
	for (const instance of pending) {
		const found = refusals[instance];
		if (found?.refusal) probes[instance].recoveryRefusal = found.refusal;
		else if (found?.error) probes[instance].recoveryLogError = found.error;
	}
	return probes;
}

export function evaluateRuntime(probes, expectedVersion) {
	return INSTANCE_ROLES.flatMap(({ instance }) => {
		const probe = probes[instance];
		const problem = probeProblem(probe);
		const runtime = { instance, checkId: "runtime", ok: !problem && probe.iface && probe.version === expectedVersion,
			detail: problem ? `RCON unavailable: ${problem}`
				: `Lua version ${probe.version ?? "unavailable"}; expected ${expectedVersion}` };
		return problem ? [runtime] : [runtime, { instance, checkId: "source-recovery", ...recoveryCheck(probe) }];
	});
}

export function compareWorlds(before, after) {
	const changes = [];
	for (const { instance } of INSTANCE_ROLES) {
		for (const key of ["surfaces", "platforms", "players", "playerStates"]) {
			const old = toList(before[instance]?.[key]).sort();
			const current = toList(after[instance]?.[key]).sort();
			if (JSON.stringify(old) !== JSON.stringify(current)) changes.push(`${instance}/${key} changed during reload`);
		}
	}
	return changes;
}

export async function waitForRuntime({ timeoutMs = 90000, expectedVersion = expectedModuleVersion(),
	probe = probeReadiness, now = () => performance.now(), sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
	const deadline = now() + timeoutMs;
	let results, probes;
	do {
		probes = probe(); results = evaluateRuntime(probes, expectedVersion);
		if (results.every(r => r.ok)) return { probes, results };
		if (results.some(r => r.blocked) || now() >= deadline) break;
		await sleep(Math.min(1000, Math.max(0, deadline - now())));
	} while (true);
	throw new Error(`Runtime readiness failed: ${results.filter(r => !r.ok).map(r => `${r.instance}: ${r.detail}`).join("; ")}`);
}

function toList(value) {
	if (Array.isArray(value)) return value;
	if (value && typeof value === "object") return Object.values(value);
	return [];
}

function probeProblem(probe) {
	if (!probe || typeof probe !== "object") return `probe reply was not a JSON object: ${JSON.stringify(probe)}`;
	if (probe.error) return probe.error;
	for (const [listKey, countKey] of [["surfaces", "surfaceCount"], ["platforms", "platformCount"], ["players", "playerCount"]]) {
		const { length } = toList(probe[listKey]);
		if (length !== probe[countKey]) return `probe reply ${listKey} carries ${length} entries but ${countKey}=${probe[countKey]}`;
	}
	if (typeof probe.iface !== "boolean") return `probe reply has no boolean iface (got ${JSON.stringify(probe.iface)})`;
	return null;
}

function probeCluster(instances = INSTANCE_ROLES.map(r => r.instance)) {
	const probes = {};
	for (const instance of instances) {
		try {
			const role = INSTANCE_ROLES.find(r => r.instance === instance);
			const line = lastLine(developmentCluster.rcon(role.host, PROBE_LUA, { timeout: RCON_TIMEOUT_MS }));
			try {
				probes[instance] = JSON.parse(line);
			} catch (error) {
				probes[instance] = { error: `unparseable RCON reply (${error.message}): ${line.slice(0, 160)}` };
			}
		} catch (error) {
			const message = String(error.stderr || error.message || error).split("\n").find(Boolean) || String(error);
			probes[instance] = { error: message.slice(0, 200) };
		}
	}
	return probes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const value = flag => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null;
	try {
		const captured = process.argv.includes("--capture-world") ? probeCluster() : null;
		if (captured && INSTANCE_ROLES.some(({ instance }) => probeProblem(captured[instance]) || !captured[instance].iface)) {
			throw new Error("Cannot capture world: both existing instances must answer RCON with the plugin loaded");
		}
		const { probes, results } = captured ? { probes: captured, results: [] } : await waitForRuntime();
		if (value("--compare")) {
			const changes = compareWorlds(JSON.parse(readFileSync(value("--compare"), "utf8")), probes);
			if (changes.length) throw new Error(changes.join("; "));
		}
		if (value("--snapshot")) writeFileSync(value("--snapshot"), JSON.stringify(probes, null, 2) + "\n", "utf8");
		for (const result of results) console.log(`PASS ${result.instance}: ${result.detail}`);
	} catch (error) { console.error(error.message); process.exitCode = 1; }
}
