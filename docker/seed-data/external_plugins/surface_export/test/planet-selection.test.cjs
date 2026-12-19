"use strict";
const test = require("node:test");
const assert = require("node:assert");

const { selectPlanetNames } = require("../dist/node/shared/planets.js");

const SPACE_LOCATION_BUCKET = [
	{ name: "space-location-unknown", type: "space-location" },
	{ name: "solar-system-edge", type: "space-location" },
	{ name: "shattered-planet", type: "space-location" },
	{ name: "surfexp_gateway_1", type: "space-location" },
	{ name: "surfexp_gateway_2", type: "space-location" },
	{ name: "surfexp_gateway_3", type: "space-location" },
	{ name: "surfexp_gateway_4", type: "space-location" },
	{ name: "surfexp_gateway_hub", type: "space-location" },
	{ name: "nauvis", type: "planet" },
	{ name: "vulcanus", type: "planet" },
	{ name: "gleba", type: "planet" },
	{ name: "fulgora", type: "planet" },
	{ name: "aquilo", type: "planet" },
	{ name: "maraxsis", type: "planet" },
	{ name: "maraxsis-trench", type: "planet" },
];

const ITEM_BUCKET = [
	{ name: "iron-plate", type: "item" },
	{ name: "space-platform-starter-pack", type: "item" },
];

test("planets are selected by entry type, out of a bucket that is not named for them", () => {
	const names = selectPlanetNames([SPACE_LOCATION_BUCKET, ITEM_BUCKET]);
	assert.deepEqual(names, [
		"aquilo", "fulgora", "gleba", "maraxsis", "maraxsis-trench", "nauvis", "vulcanus",
	]);
});

test("an empty or absent metadata set yields no options rather than throwing", () => {
	assert.deepEqual(selectPlanetNames([]), []);
	assert.deepEqual(selectPlanetNames([[]]), []);
});
