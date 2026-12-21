import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const probe = readFileSync(new URL("./hub-delivery.lua", import.meta.url), "utf8");
const empty = { "refined-concrete": 0, "stone-brick": 0 };
const loaded = { "refined-concrete": 100, "stone-brick": 100 };
const retained = { "refined-concrete": 100, "stone-brick": 0 };
const delivered = { "refined-concrete": 0, "stone-brick": 100 };

export async function verifyHubDelivery(cluster, original, { save, reject, deliver }) {
	let expected;
	function observe(host, index, action, label) {
		const data = cluster.lua(host, (`local index=${index} local action="${action}" ` + probe).replace(/\s+/g, " "));
		save(label, data);
		assert.ok(!data.error, data.error);
		const requests = data.requests.toSorted();
		if (!expected) {
			assert.equal(requests.filter(r => r[2] > 0).length, 6);
			assert.deepEqual(requests.filter(r => r[2] === 0), [
				["assembling-machine-2", "normal", 0], ["refined-concrete", "normal", 0],
			]);
			expected = requests;
		}
		assert.deepEqual(requests, expected, label + " automatic requests by item, quality and count");
		for (const stock of Object.values(data.others)) assert.deepEqual(stock, empty);
		return data;
	}
	function ready(data, stock) {
		assert.deepEqual(data.aboard, stock);
		assert.deepEqual(data.landed, empty);
		assert.deepEqual(data.demand, {});
	}
	async function window(host, index, label) {
		const start = observe(host, index, "request", label + "-request");
		assert.deepEqual(start.aboard, loaded);
		assert.deepEqual(start.landed, empty);
		assert.deepEqual(start.demand, loaded);
		const deadline = Date.now() + 120000;
		let end;
		do {
			await cluster.sleep(3000);
			end = observe(host, index, "read", label + "-end");
		} while (end.remaining > 0 && Date.now() < deadline);
		assert.equal(end.tick - start.tick, 3600);
		assert.equal(end.remaining, 0);
		assert.equal(end.hub, start.hub);
		assert.equal(end.pad, start.pad);
		assert.deepEqual(end.demand, loaded);
		assert.deepEqual(end.landed, delivered, label + " Nauvis deliveries");
		assert.deepEqual(end.aboard, retained, label + " cargo remaining on board");
		console.log(label, "Nauvis received", end.landed, "hub retained", end.aboard);
	}

	for (const host of [1, 2]) ready(observe(host, original, "setup", "setup-" + host), empty);
	ready(observe(1, original, "load", "loaded"), loaded);
	await window(1, original, "before");
	ready(observe(1, original, "reset", "pre-transfer"), loaded);
	for (const name of ["refined-concrete", "assembling-machine-2"]) {
		const armed = cluster.lua(2, `storage.sx_omit_zero="${name}" return {name=storage.sx_omit_zero}`);
		assert.equal(armed.name, name);
		const verdict = await reject(name);
		assert.equal(verdict.failedStage, "entities");
		assert.equal(verdict.measurementAvailable, true);
		assert.equal(verdict.mismatchDetails, "Missing zero construction request: " + name + "/normal");
		ready(observe(1, original, "read", name + "/source"), loaded);
		ready(observe(2, original, "read", name + "/resident"), empty);
		console.log("Refused missing", name, "source intact and unlocked, failed copy discarded");
	}
	const arrival = await deliver();
	ready(observe(2, arrival.index, "read", "arrival-loaded"), loaded);
	await window(2, arrival.index, "after");
	return arrival;
}
