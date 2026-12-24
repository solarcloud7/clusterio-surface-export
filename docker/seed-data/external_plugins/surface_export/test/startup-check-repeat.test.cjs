"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Link, SessionLost, UnavailableError } = require("@clusterio/lib");
const { InstancePlugin, PLANET_REPORT_RETRY_MS, PLANET_REPORT_MAX_RETRY_MS } = require("../dist/node/instance.js");
const messages = require("../dist/node/messages.js");

const sessionLost = () => new SessionLost("Session Lost");
// An error of the controller reaches the server through the connection, which keeps only registered classes.
const received = error => Link.errorFromResponse(Link.errorToResponse(error));
const DAMAGED = "The startup check of this server is unavailable. The file with the platform histories cannot be read.";

/** One server with three locked ships. `world.fail` can break any step, `world.steps` lists them, `world.released` the ships that were let go. */
function server(t) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const world = { steps: [], released: [], log: [], running: 0, most: 0, away: false, fail: () => {} };
	const plugin = Object.create(InstancePlugin.prototype);
	const step = async (name, action) => {
		world.steps.push(name);
		await world.fail(name);
		if (world.away && name.startsWith("controller")) throw sessionLost();
		return action?.();
	};
	plugin.logger = Object.fromEntries(["info", "verbose", "warn", "error"].map(level => [level, message => world.log.push(`${level}: ${message}`)]));
	plugin.retirementJournal = { snapshot: () => ({ id: "journal", retirements: [] }) };
	plugin.lua = { uploads: { initialize: () => step("uploads"), stop() {} }, configurePlanetPolicy: () => step("planets", () => ["nauvis"]) };
	plugin.sourceRecoveryCall = (action, index) => {
		assert.equal(world.away, false, `the game was asked to ${action} while the controller was away`);
		return step(`game ${action}`, () => {
			if (action === "begin") return { platforms: [1, 2, 3].map(platformIndex => ({ platformIndex, platformUid: `boot:${platformIndex}`, hadIdentity: true,
				hubUnitNumber: platformIndex, surfaceIndex: platformIndex, lockKind: "startup" })) };
			if (action === "reconcile") world.released.push(index);
			return { quarantined: 0 };
		});
	};
	plugin.instance = { id: 1, config: { get: () => undefined }, sendTo: (_target, message) => {
		if (message instanceof messages.OperationTimingEvent) return Promise.resolve();
		if (message instanceof messages.LineageClassifyRequest) return step("controller classify", () => ({
			verdicts: message.platforms.map(({ platformIndex }) => ({ platformIndex, verdict: "normal", hints: {} })) }));
		if (message.action === "begin") {
			world.running++;
			world.most = Math.max(world.most, world.running);
		}
		return step(`controller ${message.action}`, () => ({ mode: "plugin_history", allowAdoption: true }));
	} };
	// The rest of the start does not belong to the check.
	Object.assign(plugin, { readAppliedAutoPause: async () => null, warnIfFrozen: async () => {}, ensureLuaConsoleUnlocked: async () => {},
		sendConfigurationToLua: async () => {}, sendGatewayConfigToLua: async () => {}, handlePlatformStateChanged: async () => {}, reportAppliedPlanets() {} });
	const check = plugin.reconcileSourceRetirements;
	plugin.reconcileSourceRetirements = function (...args) { return check.apply(this, args).finally(() => { world.running--; }); };
	const event = name => {
		if (name === "drop" || name === "close") world.away = true; else world.away = false;
		plugin.onControllerConnectionEvent(name);
	};
	return { plugin, world, event, status: () => plugin.recoveryStatus, begins: () => world.steps.filter(name => name === "controller begin").length,
		tick: async ms => { t.mock.timers.tick(ms); await settle(); } };
}
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); await new Promise(resolve => setImmediate(resolve)); };
const STEPS = ["controller begin", "game begin", "controller classify", "game reconcile", "game reconcile", "game reconcile", "uploads", "planets", "game finish", "controller finish"];

for (const [index, lost] of STEPS.entries()) {
	if (STEPS.indexOf(lost) !== index) continue;
	test(`the controller goes away at the step "${lost}" and comes back: the server finishes its check without a restart`, async t => {
		const { plugin, world, event, status, begins, tick } = server(t);
		let broken = false;
		world.fail = async name => {
			if (name !== lost || broken) return;
			broken = true;
			event("drop");
		};
		await plugin.onStart();
		await settle();
		assert.equal(begins(), 1);
		assert.equal(status().state, "reconciling");
		assert.equal(status().waitingForController, true);
		assert.deepEqual(world.steps, STEPS.slice(0, index === 3 ? 4 : index + 1), "the check went on without the controller");
		const before = [...world.released];
		await tick(PLANET_REPORT_RETRY_MS);
		assert.deepEqual(world.released, before, "a ship was released while the controller was away");

		world.steps.length = 0;
		event("connect");
		await settle();
		assert.deepEqual(world.steps, STEPS, "the check starts again from its first step");
		assert.equal(status().state, "ready");
		assert.ok(!status().waitingForController);
		assert.equal(world.most, 1);
	});
}

test("while the controller stays away no ship is released, however often the check is repeated", async t => {
	const { plugin, world, event, status, tick } = server(t);
	world.fail = async name => { if (name === "controller classify") event("drop"); };
	await plugin.onStart();
	await settle();
	for (let i = 0; i < 30; i++) await tick(PLANET_REPORT_MAX_RETRY_MS);
	assert.deepEqual(world.released, []);
	assert.equal(status().waitingForController, true);
	const lines = world.log.filter(line => /waits for the controller/.test(line));
	assert.equal(lines.length, 1, "the same reason is logged once");
	assert.doesNotMatch(world.log.join("\n"), /Source recovery startup refused/, "a waiting server does not look like a refused one");
});

test("a controller that is not ready is asked again with growing pauses", async t => {
	const { plugin, world, begins, status, tick } = server(t);
	world.fail = async name => { if (name === "controller begin") throw received(new UnavailableError("Host is not connected")); };
	await plugin.onStart();
	await settle();
	let pause = PLANET_REPORT_RETRY_MS, asked = 1;
	for (let i = 0; i < 8; i++) {
		assert.equal(begins(), asked);
		await tick(pause - 1);
		assert.equal(begins(), asked, `asked again before ${pause} ms`);
		await tick(1);
		assert.equal(begins(), ++asked);
		pause = Math.min(pause * 2, PLANET_REPORT_MAX_RETRY_MS);
	}
	world.fail = async () => {};
	await tick(pause);
	assert.equal(status().state, "ready");
	assert.deepEqual(world.released, [1, 2, 3]);
});

test("a damaged file, a refusal of the game and a refusal of the controller block the server until somebody repairs it", async t => {
	for (const [step, error] of [["controller begin", received(new Error(DAMAGED))], ["controller classify", received(new Error("Recovery instance identity mismatch"))],
		["game begin", new Error("Recovery journal differs from this save; platforms remain protected")], ["game finish", new Error("Unreconciled startup protection remains")]]) {
		await t.test(step, async inner => {
			const { plugin, world, event, status, begins, tick } = server(inner);
			world.fail = async name => { if (name === step) throw error; };
			await plugin.onStart();
			await settle();
			event("drop"); event("connect");
			await tick(PLANET_REPORT_MAX_RETRY_MS);
			assert.equal(begins(), 1, "a real refusal is not repeated");
			assert.equal(status().state, "blocked");
			assert.ok(!status().waitingForController);
			assert.equal(status().error, error.message);
			assert.equal(world.log.filter(line => line.startsWith("error: Source recovery startup refused; platforms remain protected.")).length, 1);
		});
	}
	await t.test("the saved list of moved ships of this server is damaged, also without a controller", async inner => {
		const { plugin, event, status, begins } = server(inner);
		plugin.retirementLoadError = "Unexpected end of JSON input";
		event("drop");
		await plugin.onStart();
		await settle();
		assert.equal(begins(), 0);
		assert.equal(status().state, "blocked");
	});
});

for (const [end, again] of [["onStop", true], ["onExit", true], ["onStop", false], ["onExit", false]]) {
	test(`${end} ends a waiting check${again ? ", and the next start has only its own" : ""}`, async t => {
		const { plugin, world, event, begins, status, tick } = server(t);
		world.fail = async name => { if (name === "controller begin") throw sessionLost(); };
		await plugin.onStart();
		await settle();
		assert.equal(status().waitingForController, true);
		await plugin[end]();
		await settle();
		world.steps.length = 0;
		world.fail = async () => {};
		if (again) await plugin.onStart();
		await settle();
		event("drop"); event("connect");
		await tick(PLANET_REPORT_MAX_RETRY_MS);
		assert.equal(begins(), again ? 1 : 0);
		assert.deepEqual(world.released, again ? [1, 2, 3] : []);
		assert.ok(world.most <= 1);
	});
}

test("the late answer to a check of the time before a restart releases nothing", async t => {
	const { plugin, world, begins } = server(t);
	const answers = [];
	world.fail = name => name === "controller classify" ? new Promise(resolve => { answers.push(resolve); }) : undefined;
	await plugin.onStart();
	await settle();
	plugin.onExit();
	await plugin.onStart();
	await settle();
	assert.equal(answers.length, 2);
	answers[0]();
	await settle();
	assert.deepEqual(world.released, [], "the old answer released a ship of the new game");
	answers[1]();
	await settle();
	assert.deepEqual(world.released, [1, 2, 3]);
	assert.equal(begins(), 2);
});

test("events of the connection during a running check never start a second one", async t => {
	const { plugin, world, event, begins, status, tick } = server(t);
	const answers = [];
	world.fail = name => name === "controller begin" ? new Promise(resolve => { answers.push(resolve); }) : undefined;
	await plugin.onStart();
	await settle();
	for (const name of ["drop", "resume", "drop", "connect", "connect"]) { event(name); await tick(PLANET_REPORT_MAX_RETRY_MS); }
	assert.equal(begins(), 1);
	answers.shift()();
	await settle();
	assert.deepEqual(world.released, [], "the answer came over a connection that was lost in between");
	assert.equal(begins(), 2, "the controller is back, so nothing is left to wait for");
	answers.shift()();
	await settle();
	assert.equal(status().state, "ready");
	assert.equal(world.most, 1);
});
