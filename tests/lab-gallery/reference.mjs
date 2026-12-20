import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOSTS } from "./batch-lifecycle.mjs";
import { observeEngine } from "./engine-observations.mjs";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";

function record(dir, name, data) {
	writeFileSync(join(dir, name + ".json"), JSON.stringify(data, null, 2) + "\n");
}

function decode(value) {
	if (!Array.isArray(value)) return value;
	const [hi, lo, exponent] = value;
	assert.ok(value.length === 3 && value.every(Number.isSafeInteger) && Math.abs(hi) >= 2 ** 26 &&
		Math.abs(hi) < 2 ** 27 && lo >= 0 && lo < 2 ** 26 && exponent >= -1073 && exponent <= 1024);
	const m = hi + Math.sign(hi) * lo / 2 ** 26;
	return m / 2 ** 26 * 2 ** (exponent - 1);
}

function capture(cluster, dir, host, targets) {
	const indices = Object.values(targets);
	assert.ok(indices.every(Number.isSafeInteger));
	const result = cluster.lua(host, 'return remote.call("surface_export","gallery_reference",{' + indices.join(",") + '})');
	assert.ok(result.samples, result.error);
	assert.deepEqual(result.witnesses.map(decode), [1 - 2 ** -52, 1 - 2 ** -53, Number.MAX_SAFE_INTEGER]);
	assert.deepEqual(result.samples.map(s => s.index), indices);
	const samples = {};
	for (const [i, key] of Object.keys(targets).entries()) {
		const sample = result.samples[i];
		const file = cluster.instancePath(host, "script-output/gallery-reference-" + sample.index + ".jsonl");
		cluster.docker(["cp", HOSTS[host].container + ":" + file, join(dir, key + ".jsonl")]);
		samples[key] = sample;
		console.log(key, sample);
	}
	return samples;
}

function originals(cluster, host, name) {
	const result = cluster.lua(host, `
		local all={}
		local found
		for _,p in pairs(game.forces.player.platforms) do
			all[p.name]=p.index
			if p.name==${JSON.stringify(name)} then
				assert(not found)
				found={index=p.index,surface=p.surface.index}
			end
		end
		return {platforms=all,subject=found,tick=game.tick,mods=script.active_mods}
	`.replace(/\s+/g, " "));
	assert.ok(result.subject, result.error || "Missing reference platform on Game " + host);
	return { ...result, epoch: cluster.recoveryEpoch(host) };
}

export async function runReference(cluster, ids, dir) {
	const fixture = JSON.parse(readFileSync(join(dir, "fixture.json")));
	const name = fixture.platformName ?? "oneofeach-fixture-v1";
	const a = originals(cluster, 1, name);
	const b = originals(cluster, 2, name);
	record(dir, "startup", { ids, a, b });
	assert.notEqual(ids[1], ids[2]);
	assert.notEqual(a.epoch, b.epoch);
	assert.deepEqual(a.mods, b.mods);
	assert.equal(a.mods.base, loadIndex().application_version);
	assert.deepEqual(a.platforms, b.platforms);
	assert.deepEqual(a.subject, b.subject);
	console.log("Same archive on both instances", fixture.sha256, name, a.subject, "ticks", a.tick, b.tick);
	try {
		const samples = capture(cluster, dir, 1, { original: a.subject.index });
		record(dir, "samples", samples);
	} finally {
		const engine = await observeEngine(cluster);
		record(dir, "engine", engine);
		if (engine.unknown) console.warn("Engine observations unavailable", engine.unknown.slice(0, 300));
	}
}
