const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const { execFileSync } = require("node:child_process");
const { clusterio } = require("./pins.json");
const root = createRequire("/clusterio/package.json");
const plugin = root("@solarcloud7/plugin-surface-export/package.json");
const installed = [];
for (const name of ["controller", "host", "ctl", "lib"]) {
  let version;
  try { version = root(`@clusterio/${name}/package.json`).version; }
  catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; continue; }
  assert.equal(version, clusterio);
  installed.push(name);
}
for (const name of ["ctl", "lib"]) assert.ok(installed.includes(name), `@clusterio/${name} is not installed in the image`);
const role = ["controller", "host"].filter(name => installed.includes(name));
assert.equal(role.length, 1, "the image must carry exactly one of @clusterio/controller and @clusterio/host");
const local = createRequire(root.resolve("@solarcloud7/plugin-surface-export"));
assert.equal(local.resolve("@clusterio/lib"), root.resolve("@clusterio/lib"));
assert.equal(root("@solarcloud7/plugin-surface-export/module/module.json").version, plugin.version);
root("@solarcloud7/plugin-surface-export");
const path = "/clusterio/plugin-list.json";
fs.writeFileSync(path, JSON.stringify([["surface_export", "@solarcloud7/plugin-surface-export"]]));
execFileSync("gosu", ["clusterio", `/clusterio/node_modules/.bin/clusterio${role[0]}`,
  "--log-directory", "/tmp/surface-export-verify-logs", "--log-level", "error", "plugin", "list"], { timeout: 30_000 });
assert.deepEqual(JSON.parse(fs.readFileSync(path)), [["surface_export", "@solarcloud7/plugin-surface-export"]]);
