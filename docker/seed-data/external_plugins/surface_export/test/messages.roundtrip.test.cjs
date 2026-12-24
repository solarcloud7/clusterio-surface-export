"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const messages = require(path.join(__dirname, "..", "dist", "node", "messages.js"));

const PLUGIN_NAME = "surface_export";
const messageClasses = Object.entries(messages)
	.filter(([, value]) => typeof value === "function" && value.plugin === PLUGIN_NAME)
	.map(([name, cls]) => ({ name, cls }));

function sampleForType(propSchema) {
	const declared = propSchema && propSchema.type;
	const type = Array.isArray(declared) ? declared[0] : declared;
	switch (type) {
		case "integer":
		case "number": return 1;
		case "string": return "x";
		case "boolean": return true;
		case "array": return [];
		case "object": return {};
		case "null": return null;
		default: return null;
	}
}

function sampleFromSchema(schema) {
	const props = (schema && schema.properties) || {};
	const required = (schema && schema.required) || Object.keys(props);
	const out = {};
	for (const key of required) {
		out[key] = sampleForType(props[key]);
	}
	return out;
}

const overWire = message => JSON.parse(JSON.stringify(message));

test("message classes are discovered", () => {
	assert.ok(
		messageClasses.length >= 20,
		`expected >=20 message classes, discovered ${messageClasses.length}`,
	);
});

for (const { name, cls } of messageClasses) {
	test(`${name}: sending and reading back is stable`, () => {
		const sample = sampleFromSchema(cls.jsonSchema);
		const first = overWire(new cls(sample));
		const second = overWire(cls.fromJSON(first));
		assert.deepEqual(second, first, `${name} diverged after being sent and read back`);
	});

	test(`${name}: its fields agree with jsonSchema`, () => {
		const json = { ...new cls(sampleFromSchema(cls.jsonSchema)) };
		const props = (cls.jsonSchema.properties) || {};
		if (cls.jsonSchema.additionalProperties === false) {
			for (const key of Object.keys(json)) {
				assert.ok(key in props, `${name} sends "${key}" which is not in jsonSchema.properties`);
			}
		}
		for (const key of (cls.jsonSchema.required || [])) {
			assert.ok(key in json, `${name} omits required field "${key}"`);
		}
		for (const key of Object.keys(props)) {
			// Only older controllers send the retired invite field.
			if (cls === messages.PushGatewayConfigRequest && key === "discordInvite") continue;
			// Only servers of an older version send this retired field.
			if (cls === messages.ImportOperationCompleteEvent && key === "destinationPreserved") continue;
			assert.ok(key in json, `${name} omits declared field "${key}" — it can never reach the wire`);
		}
	});
}

test("the report of an import accepts the retired field of an older server and drops it", () => {
	const Ajv = require("ajv");
	const { jsonSchema, fromJSON } = messages.ImportOperationCompleteEvent;
	const accepts = new Ajv({ strict: false }).compile(jsonSchema);
	const report = { operationId: "import_1", platformName: "ship", instanceId: 2, success: true };
	assert.equal(accepts({ ...report, destinationPreserved: false }), true);
	assert.equal("destinationPreserved" in fromJSON({ ...report, destinationPreserved: true }), false);
	assert.equal(accepts({ ...report, unknown: true }), false);
});

test("gateway config accepts an older controller's invite without forwarding it", () => {
	const Ajv = require("ajv");
	const request = messages.PushGatewayConfigRequest;
	const accepts = new Ajv({ strict: false }).compile(request.jsonSchema);
	const legacy = { gateways: [], discordInvite: "old-code" };
	assert.equal(accepts(legacy), true);
	assert.deepEqual(JSON.parse(JSON.stringify(request.fromJSON(legacy))), { gateways: [] });
	assert.equal(accepts({ gateways: [], unknown: true }), false);
});
