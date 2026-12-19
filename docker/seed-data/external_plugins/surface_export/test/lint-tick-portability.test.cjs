"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const scriptUrl = pathToFileURL(path.join(__dirname, "..", "scripts", "lint-tick-portability.mjs")).href;

async function guard() {
	return import(scriptUrl);
}

test("a raw read of an absolute-tick attribute fires; same-line clock arithmetic passes", async () => {
	const { findTickViolations } = await guard();
	const names = ["tick_grown", "spoil_tick"];
	assert.equal(findTickViolations("local t = entity.tick_grown\n", "f.lua", names).length, 1);
	assert.equal(findTickViolations("local rem = entity.tick_grown - game.tick\n", "f.lua", names).length, 0);
	assert.equal(
		findTickViolations("entity.tick_grown = game.tick + data.grown_ticks_remaining\n", "f.lua", names).length,
		0);
});
