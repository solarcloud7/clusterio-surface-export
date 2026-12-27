const { test } = require("node:test");
const assert = require("node:assert/strict");
const { LuaInterface } = require("../dist/node/lib/game/lua-interface");
const { INSTANCE_SETTINGS, instanceSettingProblem } = require("../dist/node/shared/instance-settings");
const base = { batchSize: 50, showProgress: false, debugMode: true };

test("belt batching configuration is separate from entity batching and expensive trace is opt-in", async () => {
	const calls = [];
	const lua = new LuaInterface({ sendRcon: async command => { calls.push(command); return '{"configured":true,"debugMode":true}'; } }, {});
	await lua.configure(base);
	assert.match(calls[0], /\{batch_size=50,/);
	assert.match(calls[0], /show_progress=false, debug_mode=true,/);
	assert.match(calls[0], /belt_batch_size=500, belt_capture_budget=100, belt_trace=false,/);
	await lua.configure({ ...base, beltBatchSize: 125, beltCaptureBudget: 40, beltTrace: true });
	assert.match(calls[1], /belt_batch_size=125, belt_capture_budget=40, belt_trace=true,/);
});

test("invalid belt budgets never reach RCON", async () => {
	let sends = 0;
	const lua = new LuaInterface({ sendRcon: async () => { sends++; return ""; } }, {});
	for (const beltBatchSize of [0, -1, 1.5, NaN, Infinity, 1000001]) {
		await assert.rejects(lua.configure({ ...base, beltBatchSize }), /belt_batch_size must be an integer/);
		await assert.rejects(lua.configure({ ...base, beltCaptureBudget: beltBatchSize }), /belt_capture_budget must be an integer/);
	}
	assert.equal(sends, 0);
});

test("the Settings tab accepts exactly the numbers an instance accepts when it starts", async () => {
	const lua = new LuaInterface({ sendRcon: async () => '{"configured":true,"debugMode":true}' }, {});
	const key = { batch_size: "batchSize", belt_batch_size: "beltBatchSize", belt_capture_budget: "beltCaptureBudget" };
	const startsWith = (name, value) => lua.configure({ ...base, [key[name]]: value });
	const numbers = INSTANCE_SETTINGS.filter(setting => setting.kind === "number");
	assert.deepEqual(numbers.map(setting => setting.name.replace("surface_export.", "")).sort(), Object.keys(key).sort());
	for (const setting of numbers) {
		const name = setting.name.replace("surface_export.", "");
		for (const value of [setting.min - 1, setting.min, 1.5, ...(setting.max ? [setting.max, setting.max + 1] : [])]) {
			const refused = await startsWith(name, value).then(() => false, () => true);
			assert.equal(instanceSettingProblem(setting, value) !== null, refused, `${name}=${value}`);
		}
	}
});
