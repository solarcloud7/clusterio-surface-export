import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");
const selftest = fs.readFileSync(path.join(repoRoot, "docker", "seed-data", "external_plugins", "surface_export",
	"module", "interfaces", "remote", "no-tick-sync-selftest.lua"), "utf8");

test("the selftest deletes its scratch surface on the error path too, and demotes status on a leak", () => {
	const wrapper = selftest.slice(selftest.indexOf("local function no_tick_sync_selftest"));
	assert.ok(wrapper.length > 0, "could not locate the no_tick_sync_selftest wrapper");

	const pcallAt = wrapper.indexOf("pcall(run_lab");
	const cleanupAt = wrapper.indexOf("delete_scratch(surface");
	const errorReturnAt = wrapper.indexOf("if not ok then");
	assert.ok(pcallAt !== -1 && cleanupAt !== -1 && errorReturnAt !== -1,
		"the wrapper must run the lab under pcall and clean up through delete_scratch");
	assert.ok(cleanupAt > pcallAt && cleanupAt < errorReturnAt,
		"delete_scratch must run after the lab and before the error return, so a throw cannot skip it");

	assert.match(wrapper, /result\.status = "leaked"/,
		"a leak must demote status — the batch runner reads only status, so a leak reported beside a " +
		"passed status is a vacuous green");
});
