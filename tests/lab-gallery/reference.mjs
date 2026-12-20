import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
	writeFileSync(join(dir, "startup.json"), JSON.stringify({ ids, a, b }, null, 2) + "\n");
	assert.notEqual(ids[1], ids[2]);
	assert.notEqual(a.epoch, b.epoch);
	assert.deepEqual(a.mods, b.mods);
	assert.deepEqual(a.platforms, b.platforms);
	assert.deepEqual(a.subject, b.subject);
	console.log("Same archive on both instances", fixture.sha256, name, a.subject, "ticks", a.tick, b.tick);
}
