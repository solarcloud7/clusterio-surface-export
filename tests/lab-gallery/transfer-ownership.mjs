import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

export function settled({ from, to, index }, rollback) {
	if (from?.success !== true || to?.success !== true || !Number.isSafeInteger(index) || index <= 0) return false;
	if (rollback) return from.platform === index && from.original === true && from.locked === false && to.platform === -1 &&
		to.live === -1 && to.held === false;
	return from.platform === -1 && from.original === false && Number.isSafeInteger(to.platform) &&
		to.platform > 0 && to.live === to.platform && to.receiptMatches === true && to.held === false;
}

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
			if live~=nil then
				assert(type(live)=="table" and live.transfer_id==id and type(live.platform_index)=="number"
					and live.platform_index>0 and type(live.surface_index)=="number","invalid release receipt")
			end
			local receiptMatches=false
			local found=-1
			local original=false
			for _,p in pairs(game.forces.player.platforms) do
				if p.valid and p.index==${index} then original=true end
				if p.valid and p.name=="${name}" then
					assert(found==-1, "duplicate platform")
					found=p.index
					if live then receiptMatches=live.surface_index==p.surface.index and live.force_name==p.force.name end
				end
			end
			return {success=true,platform=found,original=original,receiptMatches=receiptMatches,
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
		const observation = { source, destination, index, transfer: result.transfer_id, from, to };
		if (settled(observation, rollback)) return observation;
		if (Date.now() >= deadline) {
			throw new Error("Ownership did not settle for " + result.transfer_id + " " + JSON.stringify({ from, to }));
		}
		await delay(500);
	}
}
