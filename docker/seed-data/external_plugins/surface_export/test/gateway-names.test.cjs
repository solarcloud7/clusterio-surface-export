"use strict";
const test = require("node:test");
const assert = require("node:assert");

const {
	ONE_GATE_NAME,
	ONE_GATE_NAMES,
} = require("../dist/node/shared/dto.js");

test("the Gateway hub is the only gateway", () => {
	assert.deepStrictEqual(ONE_GATE_NAMES, [ONE_GATE_NAME]);
	assert.strictEqual(ONE_GATE_NAME, "surfexp_gateway_hub");
});
