import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOSTS } from "./batch-lifecycle.mjs";
import { observeEngine } from "./engine-observations.mjs";
import { decode, readSample, differences } from "./reference-diff.mjs";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";

function record(dir, name, data) {
	writeFileSync(join(dir, name + ".json"), JSON.stringify(data, null, 2) + "\n");
}

function compare(dir, samples, before, after) {
	const left = readSample(dir, before, samples[before]);
	const right = readSample(dir, after, samples[after]);
	const key = before + "-vs-" + after;
	const changes = [];
	const summary = differences(left, right, row => changes.push(row));
	record(dir, key, changes);
	console.log(key, summary);
	return summary;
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
		const samples = {
			...capture(cluster, dir, 1, { sourceEarly: a.subject.index }),
			...capture(cluster, dir, 2, { twinEarly: b.subject.index }),
			...capture(cluster, dir, 2, { twin: b.subject.index }),
			...capture(cluster, dir, 1, { original: a.subject.index }),
		};
		record(dir, "samples", samples);
		assert.ok(samples.original.tick > samples.sourceEarly.tick && samples.twin.tick > samples.twinEarly.tick);
		const report = {
			sourceDrift: compare(dir, samples, "sourceEarly", "original"),
			twinDrift: compare(dir, samples, "twinEarly", "twin"),
			startingDifferences: compare(dir, samples, "original", "twin"),
		};
		record(dir, "comparison", { samples, report });
	} finally {
		const engine = await observeEngine(cluster);
		record(dir, "engine", engine);
		if (engine.unknown) console.warn("Engine observations unavailable", engine.unknown.slice(0, 300));
	}
}
