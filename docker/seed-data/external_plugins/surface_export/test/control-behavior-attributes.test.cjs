"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const generator = pathToFileURL(path.join(__dirname, "..", "scripts", "generate-control-behavior-attributes.mjs")).href;

test("the control-behaviour attribute table matches the pinned API index", async () => {
	const { render, INDEX_PATH, OUTPUT_PATH } = await import(generator);
	const wanted = render(JSON.parse(fs.readFileSync(INDEX_PATH, "utf8")));
	assert.equal(fs.readFileSync(OUTPUT_PATH, "utf8").replace(/\r\n/g, "\n"), wanted,
		"run node scripts/generate-control-behavior-attributes.mjs after changing the API index");
});

test("every writable control-behaviour attribute is listed or excluded with a reason", async () => {
	const { attributeTable, EXCLUDED, INDEX_PATH } = await import(generator);
	const index = JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));
	const table = attributeTable(index);
	let classes = 0;
	for (const [className, members] of Object.entries(index.classes)) {
		if (!className.endsWith("ControlBehavior")) continue;
		classes++;
		for (const [name, member] of Object.entries(members)) {
			if (member.kind !== "attribute" || !member.write) continue;
			const reason = EXCLUDED[className]?.[name];
			assert.ok(table[className].includes(name) !== Boolean(reason),
				`${className}.${name} must be either listed or excluded with a reason`);
		}
	}
	assert.ok(classes >= 40, `expected the control-behaviour classes of the pin, found ${classes}`);
	for (const [className, names] of Object.entries(EXCLUDED)) {
		for (const [name, reason] of Object.entries(names)) {
			assert.equal(index.classes[className]?.[name]?.write, true, `${className}.${name} is excluded but is not a writable attribute`);
			assert.ok(typeof reason === "string" && reason.length > 0);
		}
	}
});
