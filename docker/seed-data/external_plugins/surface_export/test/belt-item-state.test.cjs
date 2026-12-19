"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// The only test of this promise reads the Lua source: a blueprint book on a belt arrives with its blueprints.
const moduleRoot = path.join(__dirname, "..", "module");
const read = (...parts) => fs.readFileSync(path.join(moduleRoot, ...parts), "utf8");

test("a blueprint book restored from its export string is not then emptied by the nested-inventory restore", () => {
	const restoration = read("import_phases", "belt_restoration.lua");
	assert.match(restoration, /local FIELDS_CARRIED_BY_EXPORT_STRING = \{ nested_inventory = true \}/,
		"the export string IS the book's content; nested_inventory is a second copy of it");
	assert.match(restoration, /if key ~= "export_string" and not FIELDS_CARRIED_BY_EXPORT_STRING\[key\] then/,
		"measured at 2.1.11: import_stack restores a book's blueprints in full, and the nested-inventory restore "
		+ "that used to run next clears the book's inventory, which SHRINKS a book to size 0, after which its "
		+ "free-slot scan has no slots to fill and the book arrives empty. Dropping the redundant field is the "
		+ "fix that measured intact; reordering scalars before the string is NOT — import_stack replaces the "
		+ "whole stack, so a label written first is overwritten by the string's own");
	const deserializer = read("core", "deserializer.lua");
	assert.match(deserializer, /function Deserializer\.restore_nested_inventory\(inventory, items_data, item_state\)[\s\S]{0,200}?inventory\.clear\(\)/,
		"pinning the clear() this drop exists to route around. Measured at 2.1.11, blueprint-book is the ONLY "
		+ "item prototype of 400 that reports is_item_with_inventory, and when it exports a string it takes the "
		+ "export_string branch, which does not call restore_item_properties — the sole caller of "
		+ "restore_nested_inventory for an item's own inventory. That leaves ONE reachable route on the "
		+ "inventory path: extract_item_properties only attaches export_string when export_stack() succeeds "
		+ "(inventory-scanner.lua), while nested_inventory is attached unconditionally, so a book whose "
		+ "export_stack() FAILS on the source arrives carrying pages and no string, takes the non-export "
		+ "branch, and is emptied here. That route is pre-existing and untouched by the guard change; the "
		+ "belt-side drop remains load-bearing either way");
});
