import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { createCluster, DIST } from "./lineage-seams.harness.mjs";

const binary = process.env.SE_TEST_LUA;
const skip = binary ? false : "set SE_TEST_LUA and SE_PLUGIN_DIST (CI runs this on Lua 5.2 after building the plugin)";
const require = createRequire(path.join(DIST, "instance.js"));
const until = async (what, condition) => {
	for (let i = 0; i < 400 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5));
	assert.ok(condition(), what);
};

/** Server 1 loads a save that still holds a ship which moved to server 2, and another ship that never left. */
async function restoredServer(t) {
	const cluster = await createCluster({ binary });
	t.after(() => cluster.close());
	const moved = await cluster.create(1, "moved"), stayed = await cluster.create(1, "stayed");
	await cluster.restart(1);
	await cluster.save(1, "before the transfer");
	const { transfer } = await cluster.transfer(1, moved, 2);
	assert.equal(transfer.status, "completed");

	const instance = cluster.instances.get(1), lua = instance.lua.sourceRecovery.bind(instance.lua), send = instance.instance.sendTo;
	const { SessionLost } = require("@clusterio/lib");
	// `goesAway` names the step at which the connection breaks. Until `comeBack`, nothing reaches the controller.
	const net = { away: false, goesAway: null, calls: [], alone: [],
		step(name) {
			net.calls.push(name);
			if (name === net.goesAway) { net.goesAway = null; net.away = true; instance.onControllerConnectionEvent("drop"); }
		},
		async comeBack({ restarted }) {
			if (restarted) cluster.controller.recoveryReservations.clear();
			net.away = false;
			net.calls.length = 0;
			instance.onControllerConnectionEvent("connect");
		} };
	instance.instance.sendTo = async (target, message) => {
		net.step(`controller ${message.action ?? message.constructor.name}`);
		if (net.away) throw new SessionLost("Session Lost");
		return send(target, message);
	};
	instance.lua.sourceRecovery = async (action, ...args) => {
		if (net.away) net.alone.push(action);
		const reply = await lua(action, ...args);
		net.step(`game ${action}`);
		return reply;
	};
	instance.pullGatewayConfig = async () => {};
	await cluster.world(1).eval('harness.load("before the transfer")');
	instance.timingEpoch = "after the restore";
	return { cluster, instance, net, moved, stayed, lineage: transfer.lineage };
}

/** Everything a player, an administrator or another server can try with a ship. `gameDone`: the check has made its last step in the game. */
async function tryToLetGo({ cluster, instance }, index, gameDone) {
	const world = cluster.world(1);
	assert.equal(await world.eval("storage.source_recovery_ready == true"), gameDone, "the game opened at another step than expected");
	const attempt = code => world.eval(`(function() local ok = pcall(function() ${code} end) return ok end)()`);
	await attempt(`harness.SurfaceLock.unlock_current_lock(${index}, harness.SurfaceLock.get_lock_data(${index}))`);
	assert.equal(await world.eval(`(function() local ok, job = pcall(harness.async.queue_export, ${index}, "player", "admin", 2) return ok and job ~= nil end)()`),
		false, "the ship was sent to another server");
	await attempt(`harness.async.queue_export(${index}, "player", "admin", nil)`);
	const job = await world.eval(`(harness.SurfaceLock.get_lock_data(${index}) or {}).transfer_job_id`);
	for (const id of [job, "001_moved"]) if (id) await instance.lua.unlockPlatform(index, undefined, id);
	// A download is only a file, and a protected ship stays locked after it. Before the check is done not even that is possible.
	const exported = Object.values(await world.eval("harness.take_exports()") || {});
	if (!gameDone) assert.deepEqual(exported, [], "a ship was exported before the check was done");
}

for (const [step, stayedIsFree] of [["controller begin", false], ["game begin", false], ["controller LineageClassifyRequest", false],
	["game reconcile", null], ["game finish", true], ["controller finish", true]]) {
	for (const restarted of [false, true]) {
		test(`no ship leaves while the controller is away from the step "${step}" on, and the server recovers ${restarted ? "with a restarted controller" : "with the same controller"}`, { skip }, async t => {
			const server = await restoredServer(t);
			const { cluster, instance, net, moved, stayed, lineage } = server;
			net.goesAway = step;
			const done = instance.finishStartupCheck("after the restore");
			// Without this a failed test would leave the check waiting, and the run would never end.
			t.after(async () => { instance.onExit(); await Promise.allSettled([done]); });
			for (let round = 0; round < 6; round++) {
				await until("the server waits for the controller", () => instance.recoveryStatus.waitingForController);
				await tryToLetGo(server, moved, stayedIsFree === true);
				assert.equal((await cluster.platform(1, moved)).usable, false, "the ship that already moved can fly here again");
				if (stayedIsFree === false) {
					await tryToLetGo(server, stayed, false);
					assert.equal((await cluster.platform(1, stayed)).usable, false, "a ship was released that the controller has not confirmed");
				}
				instance.recoveryStatus.waitingForController = false;
				instance.endStartupPause(); // the pause is over, and the check runs again
			}
			await until("the server still waits", () => instance.recoveryStatus.waitingForController);
			await net.comeBack({ restarted });
			await done;
			assert.deepEqual(net.alone, [], "the game was told to go on without the controller");
			assert.equal(instance.recoveryStatus.state, "ready");
			assert.equal(net.calls[0], "controller begin");
			assert.equal((await cluster.platform(1, stayed)).usable, true, "the ship that never left stayed locked");
			const copies = await cluster.copies(lineage);
			assert.deepEqual(copies.map(copy => [copy.instanceId, copy.usable]), [[1, false], [2, true]]);
			await tryToLetGo(server, moved, true);
			assert.equal((await cluster.platform(1, moved)).usable, false);
		});
	}
}
