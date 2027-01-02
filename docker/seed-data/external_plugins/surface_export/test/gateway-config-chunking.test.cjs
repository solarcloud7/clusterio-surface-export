"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { GetGatewayConfigRequest, LineageClassifyRequest, RecoveryPolicyRequest } = require("../dist/node/messages.js");

const pluginDir = path.join(__dirname, "..");
const distNode = path.join(pluginDir, "dist", "node");
const helpers = require(path.join(distNode, "helpers.js"));
const { LuaInterface } = require(path.join(distNode, "lib", "game", "lua-interface.js"));
const { InstancePlugin } = require(path.join(distNode, "instance.js"));

const noopLogger = { info() {}, verbose() {}, warn() {}, error() {} };

function makeHost(reply) {
	const commands = [];
	return {
		commands,
		host: {
			async sendRcon(script) {
				commands.push(script);
				return reply(script, commands.length);
			},
		},
	};
}

function happyReply(json) {
	const ascii = helpers.toAsciiJson(json);
	const gateways = Object.keys(JSON.parse(json)).length;
	return (script) => {
		if (script.includes("configure_gateways_begin")) { return '{"ok":true}'; }
		if (script.includes("configure_gateways_chunk")) { return '{"ok":true,"received":1}'; }
		return JSON.stringify({ ok: true, gateways, bytes: ascii.length });
	};
}

function smallConfig() {
	return JSON.stringify({ surfexp_gateway_1: { targets: [] } });
}

function bigConfig() {
	const keyed = {};
	for (let g = 1; g <= 4; g++) {
		const targets = [];
		for (let t = 0; t < 60; t++) {
			targets.push({
				instanceId: 1000 + t,
				instanceName: `instance-${g}-${t}-${"x".repeat(300)}`,
				targetGateway: `surfexp_gateway_${g}`,
				online: true,
			});
		}
		keyed[`surfexp_gateway_${g}`] = { targets };
	}
	return JSON.stringify(keyed);
}

test("an oversized config flips to the staged begin/chunk/commit sequence", async () => {
	const json = bigConfig();
	const { commands, host } = makeHost(happyReply(json));
	const lua = new LuaInterface(host, noopLogger);
	const result = await lua.configureGateways(json);
	assert.equal(result.gateways, 4);

	const ascii = helpers.toAsciiJson(json);
	const expectedChunks = Math.ceil(ascii.length / helpers.GATEWAY_CONFIG_CHUNK_SIZE);
	assert.equal(commands.length, 1 + expectedChunks + 1,
		"begin + N chunks + commit, nothing else");
	assert.match(commands[0], /configure_gateways_begin", "(gwcfg_[a-z0-9_]+)", \d+, "[0-9a-f]{8}"/);
	const token = /configure_gateways_begin", "(gwcfg_[a-z0-9_]+)"/.exec(commands[0])[1];
	const beginTotal = Number(/configure_gateways_begin", "[^"]+", (\d+),/.exec(commands[0])[1]);
	assert.equal(beginTotal, expectedChunks, "begin declares the true chunk count");
	const beginChecksum = /configure_gateways_begin", "[^"]+", \d+, "([0-9a-f]{8})"/.exec(commands[0])[1];
	assert.equal(beginChecksum, helpers.simpleChecksum(ascii));
	for (let i = 1; i <= expectedChunks; i++) {
		assert.match(commands[i], new RegExp(`configure_gateways_chunk", "${token}", ${i}, \\[`),
			"chunks carry the same token with ascending 1-based indices");
		assert.ok(Buffer.byteLength(commands[i], "utf8") < 41_500,
			`chunk command ${i} stays under the wire budget`);
	}
	assert.match(commands[commands.length - 1], new RegExp(`configure_gateways_commit", "${token}"`));
});

test("reassembling the captured chunk payloads reproduces the ASCII JSON byte-for-byte", async () => {
	const json = bigConfig();
	const { commands, host } = makeHost(happyReply(json));
	const lua = new LuaInterface(host, noopLogger);
	await lua.configureGateways(json);
	const parts = [];
	for (const script of commands) {
		const m = /configure_gateways_chunk", "[^"]+", (\d+), \[(=*)\[([\s\S]*)\]\2\]\)/.exec(script);
		if (m) { parts[Number(m[1]) - 1] = m[3]; }
	}
	assert.equal(parts.filter(p => p !== undefined).length, parts.length, "no index gaps");
	assert.equal(parts.join(""), helpers.toAsciiJson(json),
		"this concat IS the seam between the Node driver and the Lua accumulator");
});

test("toAsciiJson output is pure ASCII and decodes identically", () => {
	const json = JSON.stringify({ "surfexp_gateway_1": { targets: [{ instanceName: "hübsch-工場-\"quoted\"-🚀" }] } });
	const ascii = helpers.toAsciiJson(json);
	for (let i = 0; i < ascii.length; i++) {
		assert.ok(ascii.charCodeAt(i) <= 0x7e, `code unit ${i} is not ASCII`);
	}
	assert.equal(Buffer.byteLength(ascii, "utf8"), ascii.length, "JS length == UTF-8 bytes");
	assert.deepEqual(JSON.parse(ascii), JSON.parse(json));
});

test("bracketWrap picks a level whose FIRST closing delimiter is the real end (the Lua lexer does not backtrack)", () => {
	for (const payload of ["plain", "a]]b", "a]=]b", "a]]b]=]c]==]d", "a]=", "a]==", "]=", "a]", "]"]) {
		const wrapped = helpers.bracketWrap(payload);
		const level = /^\[(=*)\[/.exec(wrapped)[1];
		const closer = `]${level}]`;
		assert.equal(wrapped.indexOf(closer), `[${level}[`.length + payload.length,
			`for ${JSON.stringify(payload)} the first ${closer} must be the terminator — an earlier one `
			+ "closes the Lua long string early and the remainder is a parse error");
		assert.equal(wrapped.slice(`[${level}[`.length, -closer.length), payload, "payload survives verbatim");
	}
});

test("a begin refusal stops the sequence before any chunk is sent", async () => {
	const json = bigConfig();
	const { commands, host } = makeHost((script) => {
		if (script.includes("configure_gateways_begin")) { return '{"ok":false,"error":"staging refused"}'; }
		return '{"ok":true}';
	});
	const lua = new LuaInterface(host, noopLogger);
	await assert.rejects(() => lua.configureGateways(json), /begin failed: staging refused/);
	assert.equal(commands.length, 1, "no chunk may follow a refused begin");
});

test("an echo-verify mismatch throws even when the instance reports ok", async () => {
	const json = smallConfig();
	const { host } = makeHost(() => '{"ok":true,"gateways":7,"bytes":1}');
	const lua = new LuaInterface(host, noopLogger);
	await assert.rejects(() => lua.configureGateways(json), /echo-verify failed/);
});

function instanceWith(lua, { logger = noopLogger, sendTo = async () => {}, get = () => undefined, server, retirements = [] } = {}) {
	const instance = { id: 42, config: { get }, server, sendTo, sendRcon: async () => "running" };
	const retirementJournal = { snapshot: () => ({ id: "journal", retirements }) };
	return new InstancePlugin(instance, logger, { lua, retirementJournal });
}

test("the boot pull returns after one warning and retries exactly once after ten seconds", { timeout: 5000 }, async t => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	const events = new EventEmitter();
	const attempts = [], warnings = [], errors = [];
	const plugin = instanceWith({}, {
		sendTo: async (target, request) => {
			attempts.push([target, request.instanceId, Date.now()]);
			throw new Error("controller unreachable");
		},
		logger: { ...noopLogger, warn: message => warnings.push(message), error: message => {
			errors.push(message);
			events.emit("failed");
		} },
	});
	const failed = once(events, "failed", { signal: t.signal });
	await plugin.sendGatewayConfigToLua();
	assert.deepEqual(attempts, [["controller", 42, 0]]);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /controller unreachable/);
	t.mock.timers.tick(9999);
	assert.equal(attempts.length, 1);
	assert.deepEqual(errors, []);
	t.mock.timers.tick(1);
	await failed;
	t.mock.timers.runAll();
	assert.deepEqual(attempts, [["controller", 42, 0], ["controller", 42, 10000]]);
	assert.equal(errors.length, 1);
	assert.match(errors[0], /running NO gateway config.*controller unreachable/);
});

async function startup(t, begin, retirements = []) {
	const dir = await fs.mkdtemp(path.join(tmpdir(), "gateway-start-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const server = { writePath: name => path.join(dir, name) };
	await fs.writeFile(server.writePath("server-settings.json"), '{"auto_pause":false}');
	const calls = [], errors = [];
	const lua = {
		signalReady: async () => {},
		uploads: { initialize: async () => {}, stop() {} },
		sourceRecovery: async (action, ...args) => {
			calls.push([action, ...args]);
			return JSON.stringify(action === "begin" ? await begin() : { success: true });
		},
		configurePlanetPolicy: async () => { calls.push(["planets"]); return ["nauvis"]; },
		configure: async () => { calls.push(["config"]); },
		configureGateways: async () => { calls.push(["gateways"]); return { gateways: 0 }; },
		listPlatformsJson: async () => [],
	};
	const plugin = instanceWith(lua, {
		server, retirements,
		get: key => key === "instance.name" ? "Instance 42" : undefined,
		logger: { ...noopLogger, error: message => errors.push(message) },
		sendTo: async (_, request) => {
			if (request instanceof LineageClassifyRequest) return {
				verdicts: request.platforms.map(({ platformIndex }) => ({ platformIndex, verdict: "normal", hints: {} })),
			};
			if (request instanceof RecoveryPolicyRequest) return { mode: "plugin_history", allowAdoption: true };
			if (request instanceof GetGatewayConfigRequest) return { gateways: [] };
		},
	});
	return { plugin, calls, errors };
}

for (const stopHook of ["onStop", "onExit"]) {
	test(`startup returns before the roster reply and ${stopHook} prevents stale work`, { timeout: 5000 }, async t => {
		const roster = new EventEmitter();
		const requested = once(roster, "request", { signal: t.signal });
		const { plugin, calls, errors } = await startup(t, async () => {
			const response = once(roster, "response", { signal: t.signal });
			roster.emit("request");
			const [reply] = await response;
			return reply;
		});
		await plugin.onStart();
		await requested;
		const completion = plugin.startup;
		assert.deepEqual(calls.map(([action]) => action), ["begin"]);
		await plugin[stopHook]();
		roster.emit("response", { success: true, platforms: [{ platformIndex: 3, platformUid: "u" }] });
		await completion;
		assert.deepEqual(calls.map(([action]) => action), ["begin"]);
		assert.deepEqual(errors, []);
	});
}

test("background recovery reconciles all 500 identities in order before finish and configuration", async t => {
	const platforms = Array.from({ length: 500 }, (_, i) => ({ platformIndex: i + 1, platformUid: `u${i}`, lockKind: "startup" }));
	const { plugin, calls, errors } = await startup(t, () => ({ success: true, platforms }),
		[{ platformUid: "u499", exportId: "retired" }]);
	await plugin.onStart();
	assert.equal(calls.some(([action]) => action === "gateways"), false);
	await plugin.startup;
	assert.deepEqual(errors, []);
	assert.equal(calls[0][0], "begin");
	assert.deepEqual(calls.slice(1, 501).map(([action, index, uid]) => [action, index, uid]),
		platforms.map(({ platformIndex, platformUid }) => ["reconcile", platformIndex, platformUid]));
	assert.deepEqual(calls[500].slice(0, 5), ["reconcile", 500, "u499", "retired", false]);
	assert.equal(JSON.parse(calls[500][5]).verdict, "normal");
	assert.deepEqual(calls.slice(501), [["planets"], ["finish"], ["config"], ["gateways"]]);
	assert.equal((await plugin.handleInstanceListPlatformsRequest({})).recovery.state, "ready");
});

test("a refused roster leaves the server blocked without finishing or configuring", async t => {
	const { plugin, calls, errors } = await startup(t, () => ({ success: false, error: "wrong journal" }));
	await plugin.onStart();
	await plugin.startup;
	assert.deepEqual(calls.map(([action]) => action), ["begin"]);
	assert.match(errors[0], /platforms remain protected.*wrong journal/);
	const { recovery } = await plugin.handleInstanceListPlatformsRequest({});
	assert.equal(recovery.state, "blocked");
	assert.equal(recovery.error, "wrong journal");
});

test("source identity parse failures include bounded raw evidence and cannot authorize deletion", async () => {
	const deleted = [];
	const plugin = instanceWith({ sourceRecovery: async () => 'RCON truncated: <bad reply>',
		deleteSourcePlatform: async id => deleted.push(id) });
	const response = await plugin.handleDeleteSourcePlatformMeasured({ platformIndex: 3, platformName: "p", exportId: "job" });
	assert.equal(response.success, false);
	assert.deepEqual(deleted, []);
	assert.match(response.error, /Source recovery identity returned invalid JSON: RCON truncated/);
});

test("debug configuration requires an applied Lua acknowledgement", async () => {
	const cfg = {batchSize: 10, showProgress: false, debugMode: true};
	for (const reply of ["", "script error", "null", "{}", '{"configured":false,"debugMode":true}', '{"configured":true,"debugMode":false}']) {
		const lua = new LuaInterface({sendRcon: async () => reply});
		await assert.rejects(lua.configure(cfg));
	}
	await new LuaInterface({sendRcon: async () => '{"configured":true,"debugMode":true}'}).configure(cfg);
});

test("platform status retains applied debug mode until successful reconfiguration", async () => {
	let configured = true;
	const errors = [];
	const plugin = instanceWith({ configure: async () => { throw Error("no reply"); }, listPlatformsJson: async () => [] }, {
		get: key => key === "surface_export.debug_mode" ? configured : 10,
		logger: { ...noopLogger, error: message => errors.push(message) },
	});
	await plugin.sendConfigurationToLua();
	assert.match(errors[0], /did not confirm the instance settings.*no reply/);
	assert.equal((await plugin.handleInstanceListPlatformsRequest({})).debugMode, null, "the game may still run with the debug mode of its save");
	plugin.lua.configure = async () => {};
	await plugin.sendConfigurationToLua();
	configured = false;
	assert.equal((await plugin.handleInstanceListPlatformsRequest({})).debugMode, true);
	plugin.lua.configure = async () => {throw Error("not applied");};
	await plugin.sendConfigurationToLua();
	assert.equal((await plugin.handleInstanceListPlatformsRequest({})).debugMode, true);
	plugin.lua.configure = async () => {};
	await plugin.sendConfigurationToLua();
	assert.equal((await plugin.handleInstanceListPlatformsRequest({})).debugMode, false);
});

function unwrapBracket(text) {
	const match = /^\[(=*)\[([\s\S]*)\]\1\]$/.exec(text);
	assert.ok(match, `not a long-bracket string: ${text.slice(0, 40)}`);
	return match[2];
}

test("go_live stages a large passenger manifest in complete 1-based chunks before activation", async () => {
	const passengers = Array.from({ length: 30 }, (_, i) => ({
		name: `player-${i}-é`,
		items: Array.from({ length: 20 }, (_, j) => ({ name: `item-${j}-${"x".repeat(60)}`, count: j + 1 })),
	}));
	const expected = helpers.toAsciiJson(JSON.stringify(passengers));
	assert.ok(expected.length > helpers.GATEWAY_CONFIG_CHUNK_SIZE, "fixture must need several chunks");
	const { commands, host } = makeHost(script => script.includes("passenger_manifest_stage")
		? '{"ok":true,"received":1}' : '{"success":true}');
	const lua = new LuaInterface(host, noopLogger);
	const reply = await lua.destinationTransferGate("1:job", "go_live", passengers);
	assert.equal(reply, '{"success":true}');
	const stages = commands.slice(0, -1);
	const total = Math.ceil(expected.length / helpers.GATEWAY_CONFIG_CHUNK_SIZE);
	assert.equal(stages.length, total);
	let joined = "";
	stages.forEach((command, i) => {
		const match = /^\/sc rcon\.print\(remote\.call\("surface_export", "passenger_manifest_stage", "1:job", (\d+), (\d+), ([\s\S]*)\)\)$/.exec(command);
		assert.ok(match, command.slice(0, 120));
		assert.equal(Number(match[1]), i + 1);
		assert.equal(Number(match[2]), total);
		joined += unwrapBracket(match[3]);
	});
	assert.equal(joined, expected);
	assert.equal(commands.at(-1), '/sc rcon.print(remote.call("surface_export", "destination_hold_json", "go_live", "1:job"))');
});

test("go_live without passengers and verify with passengers send no staging", async () => {
	for (const [action, passengers] of [["go_live", undefined], ["go_live", []], ["verify", [{ name: "alice", items: [] }]]]) {
		const { commands, host } = makeHost(() => '{"success":true}');
		const lua = new LuaInterface(host, noopLogger);
		await lua.destinationTransferGate("1:job", action, passengers);
		assert.equal(commands.length, 1);
		assert.match(commands[0], new RegExp(`destination_hold_json", "${action}", "1:job"`));
	}
});

test("a refused passenger stage prevents activation", async () => {
	const { commands, host } = makeHost(() => '{"ok":false,"error":"stale transfer"}');
	const lua = new LuaInterface(host, noopLogger);
	await assert.rejects(() => lua.destinationTransferGate("1:job", "go_live", [{ name: "alice", items: [] }]),
		/stage 1\/1 failed: stale transfer/);
	assert.equal(commands.some(command => command.includes("destination_hold_json")), false);
});

test("passengerManifest normalizes empty Lua tables and rejects refusals", async () => {
	const replies = [
		'{"success":true,"passengers":{}}',
		'{"success":true,"passengers":[{"name":"alice","items":{}},{"name":"bob"},{"name":"carol","items":[{"name":"power-armor","count":1}]}]}',
		'{"success":false,"error":"no receipt"}',
		'{"success":true,"passengers":[{"items":[]}]}',
	];
	const { commands, host } = makeHost((_script, n) => replies[n - 1]);
	const lua = new LuaInterface(host, noopLogger);
	assert.deepEqual(await lua.passengerManifest("job_1"), []);
	assert.equal(commands[0], '/sc rcon.print(remote.call("surface_export", "passenger_manifest", "job_1"))');
	assert.deepEqual(await lua.passengerManifest("job_1"), [
		{ name: "alice", items: [] }, { name: "bob", items: [] }, { name: "carol", items: [{ name: "power-armor", count: 1 }] },
	]);
	await assert.rejects(() => lua.passengerManifest("job_1"), /refused: no receipt/);
	await assert.rejects(() => lua.passengerManifest("job_1"), /no player name/);
});

test("configurePassengerCarry sends both settings and verifies the echo", async () => {
	const { commands, host } = makeHost(() => '{"armor":false,"inventory":true}');
	const lua = new LuaInterface(host, noopLogger);
	await lua.configurePassengerCarry({ armor: false, inventory: true });
	assert.match(commands[0], /passenger_carry_armor=false, passenger_carry_inventory=true/);
	await assert.rejects(() => lua.configurePassengerCarry({ armor: true, inventory: true }), /acknowledgement does not match/);
	const empty = makeHost(() => "");
	await assert.rejects(() => new LuaInterface(empty.host, noopLogger).configurePassengerCarry({ armor: true, inventory: false }), /non-JSON reply/);
});

test("gateway pushes apply passenger carry after the gateways only when present", async () => {
	const calls = [];
	const plugin = instanceWith({
		configureGateways: async () => { calls.push("gateways"); return { gateways: 0 }; },
		configurePassengerCarry: async carry => { calls.push(carry); },
	});
	assert.deepEqual(await plugin.handlePushGatewayConfig({ gateways: [], passengerCarry: { armor: true, inventory: false } }), { success: true });
	assert.deepEqual(await plugin.handlePushGatewayConfig({ gateways: [] }), { success: true });
	assert.deepEqual(calls, ["gateways", { armor: true, inventory: false }, "gateways"]);
	plugin.lua.configurePassengerCarry = async () => { throw new Error("carry echo mismatch"); };
	assert.deepEqual(await plugin.handlePushGatewayConfig({ gateways: [], passengerCarry: { armor: true, inventory: false } }),
		{ success: false, error: "carry echo mismatch" });
});

test("the destination gate handler forwards passengers to Lua", async () => {
	const seen = [];
	const plugin = instanceWith({ destinationTransferGate: async (...args) => { seen.push(args); return '{"success":true}'; } });
	const passengers = [{ name: "alice", items: [] }];
	assert.deepEqual(await plugin.handleDestinationTransferGate({ transferId: "1:job", action: "go_live", passengers }), { success: true });
	assert.deepEqual(seen, [["1:job", "go_live", passengers]]);
});
