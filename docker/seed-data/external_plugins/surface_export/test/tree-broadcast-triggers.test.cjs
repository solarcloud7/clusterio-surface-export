"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const controllerSource = fs.readFileSync(path.join(__dirname, "..", "controller.ts"), "utf8");

function methodBody(source, name) {
	const start = new RegExp(`^\\t(?:async )?${name}\\(`, "m").exec(source)?.index ?? -1;
	assert.notEqual(start, -1, `ControllerPlugin must implement ${name} — the tree cannot see cluster state without it`);
	const open = source.indexOf("{", start);
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		if (source[i] === "{") { depth += 1; }
		if (source[i] === "}") {
			depth -= 1;
			if (depth === 0) { return source.slice(open, i + 1); }
		}
	}
	throw new Error(`unbalanced braces reading ${name}`);
}

test("a host connecting or dropping rebroadcasts the tree", () => {
	assert.match(
		methodBody(controllerSource, "onHostConnectionEvent"),
		/queueTreeBroadcast\(/,
		"a host's connected flag is rendered by the tree, so its transitions must reach subscribers",
	);
});

test("an instance changing status rebroadcasts the tree", () => {
	assert.match(
		methodBody(controllerSource, "onInstanceStatusChanged"),
		/queueTreeBroadcast\(/,
		"the tree reads instance status, so a running/stopped transition must reach subscribers",
	);
});

test("the cluster-state broadcasts are not filtered down to one event kind", () => {
	const body = methodBody(controllerSource, "onHostConnectionEvent");
	assert.doesNotMatch(
		body,
		/event\s*===/,
		"broadcast on every host connection event; the tree is rebuilt whole, so the kind does not matter",
	);
});

test("planet policy and renames rebroadcast the tree, and a rename re-pushes gateway names", () => {
	const fields = controllerSource.match(/TREE_INSTANCE_CONFIG_FIELDS = new Set\(\[([^\]]*)\]\)/);
	assert.ok(fields, "the instance config fields the tree renders must be listed");
	for (const field of ["default_planet", "disabled_planets", ".planets`", "instance.name"]) {
		assert.ok(fields[1].includes(field), `${field} is rendered by the tree`);
	}
	const body = methodBody(controllerSource, "onInstanceConfigFieldChanged");
	assert.match(body, /TREE_INSTANCE_CONFIG_FIELDS\.has\(field\)[^\n]*queueTreeBroadcast\(/);
	const pushed = controllerSource.match(/GATEWAY_INSTANCE_CONFIG_FIELDS = new Set\(\[([^\]]*)\]\)/);
	assert.ok(pushed, "the instance config fields every server is told about must be listed");
	for (const field of ["instance.name", ".planets`", "default_planet", "disabled_planets"]) {
		assert.ok(pushed[1].includes(field), `${field} reaches every server`);
	}
	assert.match(body, /!GATEWAY_INSTANCE_CONFIG_FIELDS\.has\(field\)[^\n]*return;\n\t\tconst results = await gateways\.pushGatewayConfigToAllSources\(\)/,
		"transfer dialogs, alerts and routes use server names and planets, so a change reaches every server");
	assert.doesNotMatch(controllerSource, /onModPacksUpdated|mod_pack_id/, "portal colours no longer come from a mod pack setting");
});
