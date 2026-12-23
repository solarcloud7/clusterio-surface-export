import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { chestProbe, validateChest } from "./item-roundtrip.mjs";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";

import requirements from "./requirements.json" with { type: "json" };

export const rejectionCheckpoints = [["source", 1], ["refusal", 1]];

function flagProbe(contract, fixture) {
	const { name, property, entity, expected, rule } = contract;
	assert.match(property, /^LuaEntity\.[a-z_]+$/);
	assert.match(name, /^[a-zA-Z]\w*$/);
	assert.equal(typeof expected, "boolean");
	const field = property.split(".")[1];
	return { name, property, entity, fixture, detail: rule,
		probe: () => `return anchor().${field}`,
		validate(value, _, source) {
			assert.equal(typeof value, "boolean", "unknown " + property);
			if (source) assert.equal(value, expected, "unexpected starting value for " + property);
		} };
}

// One physical read per world for all probes. No serializer, payload, counters or plugin helpers.
function measure(cluster, host, platform, probes) {
	assert.match(platform, /^[\w .-]+$/);
	const reads = probes.map(({ name, fixture, entity, probe }) => {
		assert.equal(fixture.platformName, platform);
		const { x, y } = fixture.anchors.find(a => a.entity === entity);
		assert.ok(Number.isFinite(x) && Number.isFinite(y));
		return `${name}=(function()
			local function anchor()
				local name="${entity}"
				local x,y=${x},${y}
				local found=surface.find_entities_filtered{name=name,area={{x-0.6,y-0.6},{x+0.6,y+0.6}}}
				assert(#found==1, "expected one "..name..", found "..#found)
				return found[1]
			end
			${probe()}
		end)()`;
	});
	const reply = cluster.lua(host, `
		local surface,owner
		for _,p in pairs(game.forces.player.platforms) do
			if p.valid and p.name=="${platform}" then
				assert(not surface, "duplicate platform")
				surface=p.surface
				owner={index=p.index,hidden=p.hidden,surfaceHidden=p.force.get_surface_hidden(surface)}
			end
		end
		assert(surface,"missing platform")
		return {success=true,engine=script.active_mods.base,owner=owner,${reads.join(",")}}`.replace(/\s+/g, " "));
	assert.equal(reply.success, true, reply.error);
	assert.equal(reply.engine, loadIndex().application_version, "world reading differs from the API pin");
	assert.ok(Number.isSafeInteger(reply.owner?.index) && reply.owner.index > 0, "missing platform identity");
	assert.equal(typeof reply.owner.hidden, "boolean", "missing platform visibility");
	assert.equal(typeof reply.owner.surfaceHidden, "boolean", "missing surface visibility");
	return reply;
}

export function observeRoundTrip(cluster, manifest, platform, step, { initial, evidence = process.env.SX_GALLERY_EVIDENCE, negative = false }) {
	const worlds = Object.fromEntries(negative ? rejectionCheckpoints : requirements.checkpoints);
	const fixture = id => manifest.fixtures.find(f => f.id === id);
	const probes = [
		{ name: "chest", entity: "steel-chest", fixture: fixture("omnibus-adversarial-inventory"),
			probe: chestProbe, validate: validateChest, detail: "same slots, items, quality, counts, magazine rounds and armor equipment" },
		...requirements.properties.map(c => flagProbe(c, fixture(c.fixture))),
	];
	assert.equal(new Set(probes.map(p => p.name)).size, probes.length, "duplicate probe");
	const observations = [];
	const measurements = [];
	let itemLoss;
	const scenarios = [];
	let state;
	function save(fault) {
		if (evidence) writeFileSync(evidence, JSON.stringify({ initial, observations, measurements, fault, itemLoss, scenarios, state }, null, 2) + "\n");
	}
	const pending = Object.keys(worlds);
	let before;
	function check(stage, ownership, fault) {
		assert.equal(stage, pending[0], "unexpected measurement stage");
		const host = worlds[stage];
		const source = stage === "source";
		const reply = measure(cluster, host, platform, probes);
		for (const probe of probes) {
			const value = reply[probe.name];
			probe.validate(value, probe.fixture, source);
			if (probe.property && evidence) {
				observations.push({ property: probe.property, fixture: probe.fixture.id, stage, host, engine: reply.engine, value });
			}
		}
		if (evidence) {
			measurements.push({ stage, host, engine: reply.engine, chest: reply.chest, owner: reply.owner, ownership });
			save(fault);
		}
		if (!source) {
			for (const probe of probes) {
				const name = stage + "." + probe.name;
				assert.deepEqual(reply[probe.name], before[probe.name], name);
				step(name, true, probe.detail);
			}
		}
		if (source) before = structuredClone(reply);
		pending.shift();
	}
	check("source");
	return {
		sourceIndex: before.owner.index,
		recordItemLoss: proof => { itemLoss = proof; save(); },
		recordScenario: proof => { scenarios.push(proof); save(); },
		recordState: proof => { state = proof; save(); },
		confirmSource() {
			const measured = measure(cluster, worlds.source, platform, probes);
			assert.deepEqual(measured, before, "source changed during checks");
			return measured;
		},
		check,
		complete: () => assert.deepEqual(pending, [], "missing world measurements"),
	};
}
