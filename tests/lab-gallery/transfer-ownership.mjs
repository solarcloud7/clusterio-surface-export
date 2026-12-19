import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

// A debug import record precedes the controller's decision. Require the outcome in both games.
export async function waitForOwnership(cluster, { source, destination, index, name, result, rollback = false },
	{ timeout = 60000, delay = sleep } = {}) {
	assert.equal(result.platform_name, name);
	assert.equal(result.validation_success, !rollback);
	assert.ok(Number.isSafeInteger(index));
	assert.match(result.transfer_id, /^[A-Za-z0-9_.: -]+$/);
	assert.match(name, /^[A-Za-z0-9_. -]+$/);
	const state = host => {
		const observed = cluster.lua(host, `
			local id="${result.transfer_id}"
			local bucket=(storage.surface_export_transfer_receipts or {}).destination_live
			local live=bucket and bucket.records[id]
			local found=-1
			local original=false
			for _,p in pairs(game.forces.player.platforms) do
				if p.valid and p.index==${index} then original=true end
				if p.valid and p.name=="${name}" then
					assert(found==-1, "duplicate platform")
					found=p.index
				end
			end
			return {success=true,platform=found,original=original,
				locked=(storage.locked_platforms or {})[${index}]~=nil,
				held=(storage.destination_holds or {})[id]~=nil,
				live=live and live.platform_index or -1}`.replace(/\s+/g, " "));
		assert.equal(observed.success, true, observed.error);
		assert.ok(Number.isInteger(observed.platform) && Number.isInteger(observed.live), "missing platform observation");
		return observed;
	};
	const deadline = Date.now() + timeout;
	for (;;) {
		const from = state(source);
		const to = state(destination);
		if (rollback) {
			if (from.platform === index && from.locked === false && to.platform === -1 &&
				to.live === -1 && to.held === false) return;
		} else if (from.platform === -1 && from.original === false && to.platform >= 0 &&
			to.live === to.platform && to.held === false) return;
		if (Date.now() >= deadline) {
			throw new Error("Ownership did not settle for " + result.transfer_id + " " + JSON.stringify({ from, to }));
		}
		await delay(500);
	}
}
