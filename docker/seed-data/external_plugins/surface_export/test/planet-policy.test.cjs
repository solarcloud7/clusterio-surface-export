"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {LuaInterface} = require("../dist/node/lib/lua-interface.js");

function interfaceFor(response) {
	const commands = [];
	const api = new LuaInterface({sendRcon: async command => {
		commands.push(command);
		return JSON.stringify(response);
	}}, {info() {}, verbose() {}});
	return {api, commands};
}

test("planet policy accepts Lua's empty-array representation and verifies startup identity", async () => {
	const reply = {success: true, version: 1, epoch: "boot", disabledPlanets: {}, enabledPlanets: {}, defaultPlanet: "nauvis", instanceName: "One"};
	const {api, commands} = interfaceFor(reply);
	await api.configurePlanetPolicy({defaultPlanet: "nauvis", disabledPlanets: [], enabledPlanets: []}, "One", "boot");
	assert.equal(commands.length, 1);
	assert.ok(commands[0].includes("configure_planet_policy_json"));
	assert.ok(commands[0].includes('"epoch":"boot"'));
});

test("planet policy sends the server's planets and requires them echoed in order", async () => {
	const settings = {defaultPlanet: "gleba", disabledPlanets: [], enabledPlanets: ["gleba", "aquilo"]};
	const reply = {success: true, version: 1, epoch: "boot", disabledPlanets: {}, enabledPlanets: ["gleba", "aquilo"], defaultPlanet: "gleba", instanceName: "One"};
	const {api, commands} = interfaceFor(reply);
	await api.configurePlanetPolicy(settings, "One", "boot");
	assert.ok(commands[0].includes('"enabledPlanets":["gleba","aquilo"]'));
	for (const change of [{enabledPlanets: ["aquilo", "gleba"]}, {enabledPlanets: {}}, {enabledPlanets: undefined}]) {
		await assert.rejects(interfaceFor({...reply, ...change}).api.configurePlanetPolicy(settings, "One", "boot"));
	}
});

test("planet policy rejects mismatched, missing and negative acknowledgements", async () => {
	const reply = {success: true, version: 1, epoch: "boot", disabledPlanets: ["gleba"], enabledPlanets: {}, defaultPlanet: "fulgora", instanceName: "One"};
	for (const change of [{success: false, error: "invalid default"}, {version: 2}, {epoch: "old"},
		{disabledPlanets: {}}, {defaultPlanet: "nauvis"}, {instanceName: "Two"}, {disabledPlanets: null}]) {
		const {api, commands} = interfaceFor({...reply, ...change});
		await assert.rejects(api.configurePlanetPolicy({defaultPlanet: "fulgora", disabledPlanets: ["gleba"], enabledPlanets: []}, "One", "boot"));
		assert.equal(commands.length, 1, "policy failure must not replay the request");
	}
});
