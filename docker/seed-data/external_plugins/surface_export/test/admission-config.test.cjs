"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ControllerConfig } = require("@clusterio/lib");
const { plugin } = require("../dist/node/index.js");
const register = require("../" + plugin.migrationEntrypoint).default;
const limit = "surface_export.max_inflight_transfers_per_instance";
const version = "surface_export.version";

test("upgrades opt out of overlap once, even from a file without a version", () => {
	class Config extends ControllerConfig {
		static pluginMigrations = new ControllerConfig.pluginMigrations.constructor();
		static pluginVersions = new Map([[plugin.name, require("../package.json").version]]);
		static fieldDefinitions = { ...ControllerConfig.fieldDefinitions, ...plugin.controllerConfigFields,
			[version]: { type: "string", initialValue: "" } };
	}
	register({ hooks: { controllerConfig: Config.pluginMigrations }, plugin });
	const fresh = new Config("controller");
	assert.equal(fresh.get(limit), 1);
	for (const n of [3, 4, 0, 1.5, "3", "4", "0", "1.5"]) assert.throws(() => fresh.set(limit, n));
	for (const previous of [undefined, "0.12.0-beta.5", "0.13.0-beta.5"]) {
		for (const saved of [undefined, 1, 2, 3, 4]) {
			const fields = { "surface_export.max_storage_size": 73 };
			if (previous) fields[version] = previous;
			if (saved) fields[limit] = saved;
			const config = Config.fromJSON(fields, "controller");
			assert.equal(config.get(limit), 1);
			assert.equal(config.get("surface_export.max_storage_size"), 73);
			assert.equal(config.dirty, true);
			config.set(limit, "2");
			const reload = Config.fromJSON(config.toJSON(), "controller");
			assert.equal(reload.get(limit), 2);
			const later = Config.fromJSON({ ...reload.toJSON(), [version]: "0.14.0" }, "controller");
			assert.equal(later.get(limit), 2);
			later.set(limit, "1");
			assert.equal(later.get(limit), 1);
		}
	}
});
