"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const pluginDir = path.join(__dirname, "..");
const distNode = path.join(pluginDir, "dist", "node");
const { LuaInterface } = require(path.join(distNode, "lib", "lua-interface.js"));

function captureConfigureScript(cfg) {
	const sent = [];
	const host = { sendRcon: async (script) => { sent.push(script); return '{"configured":true,"debugMode":false}'; } };
	const logger = { verbose: () => {} };
	const lua = new LuaInterface(host, logger);
	return lua.configure(cfg).then(() => {
		assert.equal(sent.length, 1, "configure must send exactly one RCON script");
		return sent[0];
	});
}

const BASE_CFG = {
	batchSize: 50,
	showProgress: true,
	debugMode: false,
};

test("configure() tells the game to keep 10 exports in the save, whatever a save stored before", async () => {
	const script = await captureConfigureScript(BASE_CFG);

	assert.match(script, /max_export_cache_size=10\b/,
		"the configure payload must carry the fixed cap through to Lua — this string IS the " +
		"drop point; a field missing here disappears silently with no error on either side");

	assert.match(script, /batch_size=50\b/, "batch_size must survive the same edit");
	assert.doesNotMatch(script, /max_concurrent_jobs/, "jobs per tick is no longer a setting: the game keeps its own value of 1");
	assert.match(script, /show_progress=true\b/, "show_progress must survive the same edit");
	assert.match(script, /debug_mode=false\b/, "debug_mode must survive the same edit");
});
