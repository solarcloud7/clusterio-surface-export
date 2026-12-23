import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateRuntime, expectedModuleVersion, latestRecoveryRefusal, probeReadiness, waitForRuntime } from "../../tools/tests/cluster-readiness.mjs";

const HOST1 = "host-1";
const HOST2 = "host-2";
const VERSION = expectedModuleVersion();
const REFUSAL = "2026-09-28T02:18:42.324Z Source recovery startup refused; platforms remain protected. Repair the cause and restart "
	+ "the instance: Unidentified platform in an older save; manual reconciliation required";

const healthyHost1 = () => ({
	surfaces: ["nauvis", "platform-1"], surfaceCount: 2, platforms: ["test-v3"], platformCount: 1,
	players: ["solarcloud7"], playerCount: 1, tick: 32220740, iface: true, ready: true, version: VERSION,
});
// An empty Lua table arrives as an object.
const healthyHost2 = () => ({ ...healthyHost1(), platforms: {}, platformCount: 0 });

test("only a refusal logged after the instance's latest start counts", () => {
	const line = (id, message, timestamp = "2026-09-28T00:00:00.000Z") => JSON.stringify({ instance_id: id, message, timestamp });
	const start = "Surface Export plugin initializing...";
	const refused = "Source recovery startup refused; platforms remain protected. Repair the cause and restart the instance: boom";
	assert.equal(latestRecoveryRefusal([line(1, start), line(1, refused, "T1")], 1), `T1 ${refused}`);
	assert.equal(latestRecoveryRefusal([line(1, refused), line(1, start)], 1), null);
	assert.equal(latestRecoveryRefusal([line(1, start), line(2, refused)], 1), null);
	assert.equal(latestRecoveryRefusal(["not json", "", line(1, start), "{", line(1, refused, "T2")], "1"), `T2 ${refused}`);
	assert.equal(latestRecoveryRefusal([], 1), null);
});

test("host logs are read only for instances whose recovery is not ready", () => {
	const asked = [];
	const probes = probeReadiness([HOST1, HOST2], {
		rcon: () => ({ [HOST1]: healthyHost1(), [HOST2]: { ...healthyHost2(), ready: false } }),
		logs: instances => { asked.push(...instances); return { [HOST2]: { refusal: REFUSAL } }; },
	});
	assert.deepEqual(asked, [HOST2]);
	assert.equal(probes[HOST2].recoveryRefusal, REFUSAL);
	assert.equal(probes[HOST1].recoveryRefusal, undefined);
	const unreadable = probeReadiness([HOST1, HOST2], {
		rcon: () => ({ [HOST1]: healthyHost1(), [HOST2]: { ...healthyHost2(), ready: false } }),
		logs: () => ({ [HOST2]: { error: "no such container" } }),
	});
	assert.equal(unreadable[HOST2].recoveryLogError, "no such container");
	assert.equal(probeReadiness([HOST1], { rcon: () => ({ [HOST1]: healthyHost1() }), logs: () => assert.fail("read logs") })[HOST1].ready, true);
});

function clock() {
	let now = 0;
	return { now: () => now, sleep: async ms => { now += ms; } };
}

test("runtime readiness requires finished recovery and fails at once with the refusal line", async () => {
	const runtime = (overrides = {}) => ({ [HOST1]: { ...healthyHost1(), ...overrides }, [HOST2]: healthyHost2() });
	assert.deepEqual(evaluateRuntime(runtime(), VERSION).filter(r => !r.ok), []);
	assert.deepEqual(evaluateRuntime(runtime({ ready: false }), VERSION).filter(r => !r.ok).map(r => `${r.instance}/${r.checkId}`),
		[`${HOST1}/source-recovery`]);
	let calls = 0;
	await assert.rejects(waitForRuntime({ expectedVersion: VERSION, ...clock(),
		probe: () => { calls++; return runtime({ ready: false, recoveryRefusal: REFUSAL }); } }),
	/host-1: startup recovery refused, exports fail until repaired: .*Unidentified platform in an older save/);
	assert.equal(calls, 1);
	calls = 0;
	const result = await waitForRuntime({ expectedVersion: VERSION, ...clock(),
		probe: () => ++calls < 4 ? runtime({ ready: false }) : runtime() });
	assert.equal(calls, 4);
	assert.ok(result.results.every(r => r.ok));
});

test("a server without a complete current reading is named and never ready", () => {
	for (const [reading, reason] of [[undefined, /not a JSON object/], [{ error: "Instance is not running" }, /not running/],
		[{ ...healthyHost2(), platformCount: 1 }, /platforms carries 0 entries but platformCount=1/],
		[{ ...healthyHost2(), playerCount: undefined }, /playerCount=undefined/], [{ ...healthyHost2(), iface: undefined }, /iface/],
		[{ ...healthyHost2(), iface: false }, /expected/], [{ ...healthyHost2(), version: "0.0.0-stale" }, /version 0\.0\.0-stale/]]) {
		const failed = evaluateRuntime({ [HOST1]: healthyHost1(), [HOST2]: reading }, VERSION).filter(r => !r.ok);
		assert.deepEqual(failed.map(r => r.instance), [HOST2]);
		assert.match(failed[0].detail, reason);
	}
});

test("a server that never finishes recovering is named after 90 seconds", async () => {
	const time = clock();
	await assert.rejects(waitForRuntime({ ...time, probe: () => ({ [HOST1]: healthyHost1(), [HOST2]: { ...healthyHost2(), ready: false } }) }),
		/readiness failed: host-2: storage\.source_recovery_ready is not true/);
	assert.equal(time.now(), 90000);
});
