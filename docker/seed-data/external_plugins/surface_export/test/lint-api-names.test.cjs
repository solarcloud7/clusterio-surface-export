"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const fs = require("node:fs");

const scriptUrl = pathToFileURL(path.join(__dirname, "..", "scripts", "lint-api-names.mjs")).href;
const indexPath = path.join(__dirname, "..", "scripts", "factorio-api-index.json");
const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));

async function guard() {
	return import(scriptUrl);
}

async function verdict(source) {
	const { collectReads, classifyReads } = await guard();
	return classifyReads(collectReads(source, "f.lua"), index);
}

test("a bare read of an absent member fires — the auto_launch and planting_position incidents", async () => {
	const launch = await verdict("local mode = entity.auto_launch\n");
	assert.equal(launch.failures.length, 1);
	assert.equal(launch.failures[0].name, "auto_launch");
	assert.equal(launch.failures[0].context, "bare");

	const planting = await verdict("local p = entity.planting_position\n");
	assert.equal(planting.failures.length, 1);
	assert.equal(planting.failures[0].name, "planting_position");
});

test("the safe_get arm survives the AST rewrite, in BOTH call shapes", async () => {
	const qualified = await verdict('local v = GameUtils.safe_get(entity, "driver_is_main_gunner")\n');
	assert.equal(qualified.failures.length, 1, "GameUtils.safe_get(...) is the shape every live call site uses — "
		+ "matching only the unqualified call would drop the founding incident's coverage entirely");
	assert.equal(qualified.failures[0].context, "safe_get");

	const bare = await verdict('local v = safe_get(entity, "driver_is_main_gunner")\n');
	assert.equal(bare.failures.length, 1);
});

test("the pcall-probe arm covers a probe-only receiver — the live stack.spoil_result misname", async () => {
	const { failures } = await verdict(
		"local ok, r = pcall(function() return stack.spoil_result end)\n");
	assert.equal(failures.length, 1);
	assert.equal(failures[0].receiver, "stack");
	assert.equal(failures[0].className, "LuaItemStack");
	assert.equal(failures[0].context, "probe");
	assert.ok(failures[0].elsewhere, "spoil_result exists on LuaItemPrototype, and the report must say so");
});

test("a member the pin has but the supported floor lacks fails, with the pin as its own floor as control", async () => {
	const { collectReads, classifyReads } = await guard();
	const reads = collectReads("local h = entity.health\n", "f.lua");
	assert.deepEqual(classifyReads(reads, index, index).failures, []);
	const floor = structuredClone(index);
	floor.application_version = "0.0.1";
	delete floor.classes.LuaEntity.health;
	const { failures } = classifyReads(reads, index, floor);
	assert.equal(failures.length, 1);
	assert.equal(failures[0].name, "health");
	assert.equal(failures[0].floorVersion, "0.0.1");
});
