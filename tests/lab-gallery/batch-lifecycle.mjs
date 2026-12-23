import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { developmentCluster, CONTROLLER, HOSTS, sleep } from "../../tools/shared/cluster-transport.mjs";
import { parseInstanceList } from "../../tools/shared/cluster-instances.mjs";
import { requireColumns } from "../../tools/shared/ctl-table.mjs";
import { dirname, join } from "node:path";
import { redactDiagnostic } from "../../tools/shared/diagnostics.mjs";

export { HOSTS, sleep } from "../../tools/shared/cluster-transport.mjs";
export const { docker, ctl, rcon, lua, instanceIds, instance, instanceDir } = developmentCluster;

export function instancePath(host, suffix) {
	return `${instanceDir(host)}/${suffix}`;
}

export function recoveryEpoch(host) {
	const result = lua(host, "return {success=true,epoch=storage.source_recovery_epoch,ready=storage.source_recovery_ready}");
	if (!result.ready || !result.epoch) throw new Error(`Host ${host} has not finished recovery`);
	return result.epoch;
}

export function fetchTransferSummaries() {
	let out;
	try {
		out = ctl("surface-export", "list-transfers", String(200));
	} catch (error) {
		console.error(`preflight: transfer-registry query unavailable — ${error.message}`);
		return null;
	}
	const parseFailures = [];
	const lines = String(out).split(/\r?\n/).map(line => line.trim()).filter(Boolean).reverse();
	for (const line of lines) {
		try {
			const parsed = JSON.parse(line);
			if (Array.isArray(parsed)) return parsed;
			parseFailures.push(`parsed but not an array: ${line.slice(0, 80)}`);
		} catch (parseError) {
			parseFailures.push(`${line.slice(0, 80)} -> ${parseError.message}`);
		}
	}
	console.error("preflight: transfer-registry query returned no JSON array; tried "
		+ `${lines.length} line(s): ${parseFailures.join(" | ") || "(no output)"}`);
	return null;
}

export function preflightState(host) {
	return lua(host, `local function n(t) return table_size(t or {}) end;` +
		`local evidence={}; for id,t in pairs(storage.committed_source_transfer_tombstones or {}) do ` +
		`t=type(t)=='table' and t or {}; ` +
		`local valid=t.transfer_id==id and type(t.surface_index)=='number' and t.surface_index>0 ` +
		`and type(t.platform_index)=='number' and t.platform_index>0 and type(t.force_name)=='string'; ` +
		`local s=valid and game.surfaces[t.surface_index]; local f=valid and game.forces[t.force_name]; ` +
		`local p=f and f.platforms[t.platform_index]; evidence[#evidence+1]={validIdentity=valid,` +
		`deletedTick=t.source_deleted_tick or false,surfacePresent=(s and s.valid) or false,` +
		`platformPresent=(p and p.valid) or false}; end;` +
		`return {success=true,tick=game.tick,players=#game.connected_players,paused=game.tick_paused,` +
		`ready=storage.source_recovery_ready,journal=storage.source_recovery_journal,epoch=storage.source_recovery_epoch,` +
		`counter=storage.async_job_id_counter,latches=n(storage.latch_rearm_jobs),fault=storage.sx_gallery_fault_count~=nil,` +
		`plugin=remote.interfaces['surface_export']~=nil,` +
		`jobs=n(storage.async_jobs),locks=n(storage.locked_platforms),holds=n(storage.destination_holds),` +
		`tombstones=n(storage.committed_source_transfer_tombstones),tombstoneEvidence=evidence}`);
}

export function assertLeaseClean(host, state, phase) {
	const problems = [];
	if (state.success !== true) problems.push(`lua error: ${state.error}`);
	if (state.players !== 0) problems.push(`${state.players} connected player(s)`);
	if (state.paused !== false) problems.push("game is tick-paused or pause state unknown");
	if (state.plugin !== true) problems.push("surface_export remote missing");
	for (const key of ["jobs", "locks", "holds"]) {
		if (state[key] !== 0) problems.push(`${key}=${state[key]}`);
	}
	// Deletion receipts are retained for replay safety, not active leases. Accept them only
	// with a completed deletion and independently absent source surface/platform; never clear them.
	if (state.tombstones !== 0 && !(Array.isArray(state.tombstoneEvidence)
		&& state.tombstoneEvidence.length === state.tombstones
		&& state.tombstoneEvidence.every(record => record?.validIdentity === true
			&& Number.isSafeInteger(record.deletedTick) && record.deletedTick >= 0
			&& record.surfacePresent === false && record.platformPresent === false))) {
		problems.push(`unresolved tombstones=${state.tombstones}`);
	}
	if (problems.length) {
		throw new Error(`${phase}: host ${host} lease/preflight REFUSED (never repaired): ${problems.join("; ")}`);
	}
}

export function loadedSave(host) {
	const out = ctl("instance", "save", "list", instance(host));
	const loaded = requireColumns(out, ["name", "loaded"], "instance save list").filter(row => row.loaded === "true");
	if (loaded.length === 1 && loaded[0].name) return loaded[0].name;
	throw new Error(`Expected exactly one loaded save for host ${host}`);
}

// A new private cluster has no previous owner or ID history. Never reset it to fix a bad boot.
export function inspectInitialPair(io, files) {
	const history = io.fetchTransferSummaries();
	if (!Array.isArray(history) || history.length) throw new Error("Expected an empty transfer history on first boot");
	for (const host of [1, 2]) {
		const name = io.loadedSave(host);
		if (!name || name !== files[host]) throw new Error(`Host ${host} loaded ${name}, expected ${files[host]}`);
		const journal = io.readContainerJson(host, io.instancePath(host, "surface_export_source_retirements.json"));
		assertLegacySaveJournal(host, journal);
		const state = io.preflightState(host);
		assertLeaseClean(host, state, "first boot");
		if (state.ready !== true || state.journal !== journal.id || typeof state.epoch !== "string" || !state.epoch
			|| !Number.isSafeInteger(state.counter) || state.counter < 0 || state.latches !== 0
			|| state.tombstones !== 0 || state.fault !== false) {
			throw new Error(`Host ${host}: incomplete recovery or used fixture on first boot`);
		}
	}
}

export async function waitReady(host, timeoutMs = 180_000, read = lua) {
	const deadline = Date.now() + timeoutMs;
	let lastError;
	while (Date.now() < deadline) {
		try {
			const state = read(host, `return {success=true,tick=game.tick,plugin=remote.interfaces['surface_export']~=nil,` +
				`recoveryReady=storage.source_recovery_ready==true}`);
			if (state.success && state.plugin && state.recoveryReady === true) return state;
			lastError = new Error(`plugin not ready: ${JSON.stringify(state)}`);
		} catch (error) { lastError = error; }
		await sleep(2000);
	}
	throw new Error(`host ${host} did not become RCON-ready: ${lastError?.message}`);
}

export function readContainerJson(host, path) {
	return JSON.parse(docker(["exec", HOSTS[host].container, "cat", path]));
}

// Watch the exact export job. A source refusal never produces a destination report.
export async function transferPlatform(io, source, index, destinationId, label, timeoutMs = 240_000) {
	const destination = source === 1 ? 2 : 1;
	if (![1, 2].includes(source) || ![index, destinationId].every(Number.isSafeInteger)) throw new Error("Invalid transfer target");
	const marker = io.dropMarker(destination, label);
	const baseline = io.transferFailureLines()?.length;
	const reply = io.rcon(source, `/transfer-platform ${index} ${destinationId}`);
	const job = reply.match(/Export queued: ([A-Za-z0-9_.-]+)\s*$/m)?.[1];
	if (!job) throw new Error("Export did not confirm a queued job. " + redactDiagnostic(reply));
	const deadline = Date.now() + timeoutMs;
	let lastReadError;
	do {
		for (const path of io.filesNewerThanMarker(destination, marker, "debug_import_result_*.json")) {
			try {
				const result = io.readContainerJson(destination, path);
				if (result.transfer_id?.endsWith(":" + job)) return result;
			} catch (error) { lastReadError = error.message; }
		}
		const status = io.lua(source, `
			local r=(storage.async_job_results or {})["${job}"]
			local p=game.forces.player.platforms[${index}]
			return {job=r and r.job_id,failed=r and r.failed,reason=r and r.error,
				present=p~=nil and p.valid,locked=(storage.locked_platforms or {})[${index}]~=nil,tick=game.tick}
		`.replace(/\s+/g, " "));
		if (status.error) lastReadError = status.error;
		if (status.job === job && status.failed === true) {
			const reason = redactDiagnostic(String(status.reason ?? "reason unavailable"));
			const diagnosis = { stage: "export", source, index, destinationId, job, reason,
				present: status.present, locked: status.locked, tick: status.tick };
			io.recordFailure(diagnosis);
			throw Object.assign(new Error(`Export ${job} refused on Game ${source}. ${reason}. Platform ${index} present=${status.present}, locked=${status.locked}`), { diagnosis });
		}
		if (baseline !== undefined) {
			const failure = io.transferFailureLines()?.slice(baseline).find(line => line.includes(job));
			if (failure) throw new Error("Transfer failed before a matching import report. " + redactDiagnostic(failure));
		}
		await io.sleep(250);
	} while (Date.now() < deadline);
	throw new Error(`No matching import report for ${job} on Game ${destination} within ${timeoutMs} ms. Ownership unknown.` +
		(lastReadError ? " Last read failed. " + redactDiagnostic(lastReadError) : ""));
}

export function assertLegacySaveJournal(host, journal) {
	if (journal?.v !== 1 || typeof journal.id !== "string" || !journal.id
		|| !Array.isArray(journal.retirements) || journal.retirements.length !== 0) {
		throw new Error(`Legacy gallery saves require a fresh disposable instance on host ${host}; `
			+ "recovery history is present or unavailable. Do not clear the journal.");
	}
}

export function createBatchLifecycle() {
	const snapshotIO = {
		preflight() {
			for (const host of [1, 2]) {
				assertLeaseClean(host, preflightState(host), "before snapshot");
				const pending = lua(host, "return {count=table_size(storage.latch_rearm_jobs or {})}");
				if (pending.count !== 0) throw new Error("Circuit restoration pending before snapshot");
			}
		},
		save(host, name) {
			const result = lua(host, `game.server_save('${name.slice(0, -4)}'); return {success=true,tick=game.tick}`);
			if (!result.success) throw new Error(`Snapshot request failed: ${result.error}`);
			return result.tick;
		},
		async confirm(host, name) {
			const deadline = performance.now() + 120000;
			let previous = null, stable = 0, lastError = null;
			while (performance.now() < deadline) {
				let size;
				try { size = Number(docker(["exec", HOSTS[host].container, "stat", "-c", "%s", instancePath(host, `saves/${name}`)]).trim()); }
				catch (error) {
					if (lastError === null) console.warn(`Waiting for snapshot file on host ${host}: ${error.message}`);
					lastError = error; previous = null; stable = 0; await sleep(500); continue;
				}
				stable = size > 0 && size === previous ? stable + 1 : 0;
				if (stable >= 2) { console.log(`snapshot confirmed: host ${host} / ${name}`); return; }
				previous = size; await sleep(500);
			}
			throw new Error(`Snapshot incomplete: host ${host} / ${name}`, { cause: lastError });
		},
		async reload(host, name) {
			const status = parseInstanceList(ctl("instance", "list")).find(row => String(row.id) === instance(host))?.status;
			if (status === "running") ctl("instance", "stop", instance(host));
			else if (status !== "stopped") throw new Error(`Cannot restore host ${host} while status is ${status}`);
			ctl("instance", "start", instance(host), "--save", name);
			await waitReady(host);
		},
	};

	// A reference run owns both disposable worlds. Never rewind a development
	// instance or its journal.
	async function referenceSnapshot() {
		if (!/^sx-gallery-[a-f0-9]{16}$/.test(process.env.SX_GALLERY_PROJECT ?? "") ||
			process.env.SX_GALLERY_SCENARIO !== "reference") throw new Error("Requires a private Gallery reference pair");
		const name = `speaker-${randomUUID()}-transferred.zip`;
		snapshotIO.preflight();
		const tick = snapshotIO.save(2, name);
		await snapshotIO.confirm(2, name);
		return { name, tick };
	}

	async function reloadReferenceDestination(afterSave) {
		const snapshot = await referenceSnapshot();
		const { name } = snapshot;
		await afterSave(snapshot);
		snapshotIO.preflight();
		await snapshotIO.reload(2, name);
		const loaded = loadedSave(2);
		if (loaded !== name) throw new Error(`Expected ${name}, loaded ${loaded}`);
		snapshotIO.preflight();
		return loaded;
	}

	function dropMarker(host, name) {
		if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error("Invalid marker name");
		const marker = `/tmp/gallery-suite-${name}`;
		docker(["exec", HOSTS[host].container, "sh", "-c", `touch ${marker}`]);
		return marker;
	}

	function filesNewerThanMarker(host, marker, glob) {
		try {
			return docker(["exec", HOSTS[host].container, "sh", "-c",
				`find '${instancePath(host, "script-output")}' -maxdepth 1 -name '${glob}' -newer '${marker}' 2>/dev/null || true`])
				.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
		} catch (error) {
			console.error(`filesNewerThanMarker(host ${host}): ${error.message}`);
			return [];
		}
	}

	function transferFailureLines() {
		try {
			const out = docker(["exec", CONTROLLER, "sh", "-c",
				"grep -h 'Transfer failed:' /clusterio/logs/cluster/cluster-*.log 2>/dev/null || true"]);
			return out.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
		} catch (error) {
			console.error(`transferFailureLines: ${error.message}`);
			return null;
		}
	}

	function recordFailure(diagnosis) {
		if (process.env.SX_GALLERY_EVIDENCE) {
			const path = join(dirname(process.env.SX_GALLERY_EVIDENCE), "transfer-failure.json");
			writeFileSync(path, JSON.stringify(diagnosis, null, 2) + "\n");
		}
	}

	return {
		sleep, docker, rcon, lua, instanceIds, instancePath,
		preflightState, assertLeaseClean, loadedSave, readContainerJson, recoveryEpoch, fetchTransferSummaries,
		reloadReferenceDestination, dropMarker, filesNewerThanMarker, transferFailureLines, recordFailure,
		transfer(source, index, destinationId, label) { return transferPlatform(this, source, index, destinationId, label); },
	};
}
