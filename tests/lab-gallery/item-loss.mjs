// Run the manifest's destructive item-loss case on a cloned pad in the existing Gallery pair.
import assert from "node:assert/strict";
import { settled, waitForOwnership } from "./transfer-ownership.mjs";

const id = "gate-item-loss";

export function assertItemLoss(manifest, proof) {
	const { lifecycle } = manifest.fixtures.find(f => f.id === id);
	assert.equal(lifecycle.act, "transfer");
	assert.equal(lifecycle.expect, "gate-failure");
	const seed = lifecycle.setup.find(op => op.op === "spawn_item");
	const hook = lifecycle.setup.find(op => op.name === "test_force_item_loss" && op.end === "dest");
	assert.ok(proof && proof.id === id, "Missing gate-item-loss evidence");
	const { before, after, result, ownership } = proof;
	assert.ok(Number.isSafeInteger(before.index) && before.index > 0);
	assert.equal(before.count, seed.count);
	assert.equal(after.index, before.index);
	assert.equal(after.count, before.count);
	assert.equal(ownership.source, 1);
	assert.equal(ownership.destination, 2);
	assert.equal(ownership.index, before.index);
	assert.match(ownership.transfer, /^[A-Za-z0-9_.: -]+$/);
	assert.ok(settled(ownership, true), "Original must be unlocked and destination absent");
	assert.equal(result.validation_success, false);
	const v = result.validation_result;
	assert.equal(v.measurementAvailable, true);
	assert.equal(v.failedStage, "items");
	assert.deepEqual(v.injectedItemLoss, { name: seed.name, removed: hook.value });
	assert.equal(v.totalItemLoss, hook.value);
	assert.deepEqual(v.itemLossByType[seed.name], {
		expected: seed.count, actual: seed.count - hook.value, loss: hook.value,
	});
	for (const check of lifecycle.verify) {
		assert.equal(check.op, "eq");
		if (check.check === "report_field") {
			assert.equal(check.path.split(".").reduce((r, key) => r?.[key], result), check.expected, check.path);
		} else {
			assert.equal(check.check, "physical_read");
			assert.equal(check.end, "source");
			assert.equal(check.locator.anchor, seed.into);
			assert.equal(check.read, "item_count");
			assert.equal(check.item, seed.name);
			assert.equal(after.count, check.expected);
		}
	}
}

export async function exerciseItemLoss(cluster, manifest, destinationId) {
	const fixture = manifest.fixtures.find(f => f.id === id);
	const seed = fixture.lifecycle.setup.find(op => op.op === "spawn_item");
	const { x, y } = fixture.anchors.find(a => a.name === seed.into);
	assert.ok(Number.isFinite(x) && Number.isFinite(y));
	assert.equal(seed.name, "iron-plate");
	const call = (host, method) => {
		const r = cluster.lua(host, `return remote.call("surface_export","lifecycle_${method}","${id}",tostring(game.tick))`);
		assert.equal(r.ok, true, r.error);
		return r;
	};
	const { scratchIndex: index, scratchName: name } = call(1, "setup");
	assert.ok(Number.isSafeInteger(index) && index > 0);
	assert.match(name, /^se-lifecycle-scratch-gate-item-loss-\d+$/);
	function read() {
		const r = cluster.lua(1, `local p=game.forces.player.platforms[${index}]
			assert(p and p.valid and p.name=="${name}", "missing original scratch")
			local chests=p.surface.find_entities_filtered{name="steel-chest",position={${x},${y}},radius=0.6}
			assert(#chests==1,"missing or ambiguous scratch chest")
			return {index=p.index,count=chests[1].get_inventory(defines.inventory.chest).get_item_count("iron-plate")}`.replace(/\s+/g, " "));
		assert.equal(r.count, seed.count, r.error ?? "Missing source plates");
		return r;
	}
	const before = read();
	try {
		assert.deepEqual(call(2, "dest_setup").armedHooks, ["test_force_item_loss"]);
		const marker = cluster.dropMarker(2, id);
		cluster.rcon(1, `/transfer-platform ${index} ${destinationId}`);
		const { result } = await cluster.waitForImportResult(2, marker);
		const ownership = await waitForOwnership(cluster, { source: 1, destination: 2, index, name, result, rollback: true });
		const { failedStage, measurementAvailable, totalItemLoss, itemLossByType, injectedItemLoss } = result.validation_result;
		const proof = { id, before, after: read(), ownership, result: {
			validation_success: result.validation_success,
			validation_result: { failedStage, measurementAvailable, totalItemLoss, itemLossByType, injectedItemLoss },
		} };
		assertItemLoss(manifest, proof);
		// Only remove the scratch after confirming the original and its contents.
		assert.equal(call(1, "teardown").deletedScratch, true);
		// Surface deletion is deferred until the end of the tick.
		const cleanup = cluster.lua(1, `for _,p in pairs(game.forces.player.platforms) do
			assert(p.index~=${index} and p.name~="${name}","scratch still present")
			end return {success=true}`.replace(/\s+/g, " "));
		assert.equal(cleanup.success, true, cleanup.error);
		return proof;
	} finally {
		call(2, "teardown");
	}
}
