"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {LuaInterface} = require("../dist/node/lib/lua-interface.js");
const {appliedPlanetList, configuredPlanets, retiredPlanetSettings} = require("../dist/node/shared/planets.js");

function interfaceFor(response) {
	const commands = [];
	const api = new LuaInterface({sendRcon: async command => {
		commands.push(command);
		return JSON.stringify(response);
	}}, {info() {}, verbose() {}});
	return {api, commands};
}

test("an empty planet list is sent as an empty array, accepted in Lua's empty-table form, and the applied list is returned", async () => {
	const reply = {success: true, version: 2, epoch: "boot", planets: {}, applied: ["nauvis", "fulgora", "gleba"], instanceName: "One"};
	const {api, commands} = interfaceFor(reply);
	assert.deepEqual(await api.configurePlanetPolicy([], "One", "boot"), ["nauvis", "fulgora", "gleba"]);
	assert.equal(commands.length, 1);
	assert.ok(commands[0].includes("configure_planet_policy_json"));
	assert.ok(commands[0].includes('"version":2'));
	assert.ok(commands[0].includes('"planets":[]'));
	assert.ok(commands[0].includes('"epoch":"boot"'));
});

test("planet policy sends the server's planets and requires them echoed in order", async () => {
	const reply = {success: true, version: 2, epoch: "boot", planets: ["gleba", "aquilo"], applied: ["gleba", "aquilo"], instanceName: "One"};
	const {api, commands} = interfaceFor(reply);
	assert.deepEqual(await api.configurePlanetPolicy(["gleba", "aquilo"], "One", "boot"), ["gleba", "aquilo"]);
	assert.ok(commands[0].includes('"planets":["gleba","aquilo"]'));
	for (const change of [{planets: ["aquilo", "gleba"]}, {planets: {}}, {planets: undefined}, {planets: "gleba,aquilo"}]) {
		await assert.rejects(interfaceFor({...reply, ...change}).api.configurePlanetPolicy(["gleba", "aquilo"], "One", "boot"));
	}
});

test("planet policy rejects mismatched, missing and negative acknowledgements and a malformed applied list", async () => {
	const reply = {success: true, version: 2, epoch: "boot", planets: ["fulgora"], applied: ["fulgora"], instanceName: "One"};
	for (const change of [{success: false, error: "invalid default"}, {version: 1}, {epoch: "old"}, {instanceName: "Two"},
		{applied: undefined}, {applied: {}}, {applied: []}, {applied: ["gleba"]}, {applied: ["fulgora", "fulgora"]}, {applied: ["fulgora", ""]}, {applied: "fulgora"}]) {
		const {api, commands} = interfaceFor({...reply, ...change});
		await assert.rejects(api.configurePlanetPolicy(["fulgora"], "One", "boot"));
		assert.equal(commands.length, 1, "policy failure must not replay the request");
	}
});

test("the planets setting is a comma-separated list, trimmed, without duplicates or empty names", () => {
	assert.deepEqual(configuredPlanets(" gleba, aquilo ,gleba,, "), ["gleba", "aquilo"]);
	assert.deepEqual(configuredPlanets(""), []);
	assert.deepEqual(configuredPlanets(undefined), []);
	assert.deepEqual(configuredPlanets(7), []);
});

test("an applied list is a non-empty list of distinct names", () => {
	assert.deepEqual(appliedPlanetList(["nauvis", "gleba"]), ["nauvis", "gleba"]);
	for (const value of [undefined, null, [], {}, "nauvis", ["nauvis", "nauvis"], ["nauvis", ""], ["nauvis", 3]]) {
		assert.equal(appliedPlanetList(value), null, JSON.stringify(value));
	}
});

test("the retired settings stop startup only when they would have changed which planets the server has", () => {
	const retired = (values) => retiredPlanetSettings(values);
	assert.equal(retired({}), null, "neither setting stored");
	assert.equal(retired({"surface_export.default_planet": "nauvis", "surface_export.disabled_planets": ""}), null, "both at their defaults");
	assert.equal(retired({"surface_export.default_planet": " nauvis ", "surface_export.disabled_planets": " , "}), null, "defaults with whitespace");
	assert.equal(retired({"surface_export.disabled_planets": ""}), null);
	assert.match(retired({"surface_export.default_planet": "gleba", "surface_export.disabled_planets": ""}),
		/surface_export\.default_planet \("gleba"\) and surface_export\.disabled_planets \(""\) were removed.*Set surface_export\.planets/);
	assert.match(retired({"surface_export.default_planet": "nauvis", "surface_export.disabled_planets": "vulcanus"}), /\("vulcanus"\)/);
	assert.match(retired({"surface_export.disabled_planets": "vulcanus"}), /\(""\) and surface_export\.disabled_planets \("vulcanus"\)/);
	assert.match(retired({"surface_export.default_planet": ""}), /were removed/, "an empty default never started before either");
	assert.equal(retired({"surface_export.planets": "gleba", "surface_export.default_planet": "fulgora", "surface_export.disabled_planets": "gleba"}), null,
		"a planets list makes the retired settings irrelevant, as it did before");
	assert.match(retired({"surface_export.planets": " , ", "surface_export.default_planet": "fulgora"}), /were removed/, "a list of blanks is empty");
});
