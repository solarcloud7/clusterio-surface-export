import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { checkFixtures, checkInstances, diagnose } from "../../tools/tests/doctor.mjs";
import { loadGalleryManifest } from "../lab-gallery/manifest.mjs";

test("an unreadable game, a missing peer and a different version cannot be reported as healthy", () => {
	const names = ["West", "East"];
	const west = { name: "West", status: "running", version: "1.2.3", verdict: "MATCH" };
	const east = { ...west, name: "East", verdict: "UNREADABLE" };
	const health = rows => checkInstances(rows, names, "1.2.3");
	assert.equal(health([west, { ...east, verdict: "MATCH" }]), "pass");
	assert.equal(health([west, east]), "warn");
	for (const peers of [[], [west], [east, east], [west, { ...east, status: "stopped" }],
		[west, { ...east, version: null }], [west, { ...east, version: "1.1.0" }],
		[west, { ...east, verdict: "MISMATCH" }]]) assert.throws(() => health(peers));
});

test("the fixture check rejects a changed save even with a well-formed manifest", () => {
	const manifest = loadGalleryManifest(new URL("../../", import.meta.url));
	manifest.saves.destination.sha256 = "0".repeat(64);
	assert.throws(() => checkFixtures(manifest, manifest.engineVersion), /Wrong destination/);
});

test("a matching build in another checkout is identified without certifying this checkout", async () => {
	const version = JSON.parse(readFileSync(new URL("../../docker/seed-data/external_plugins/surface_export/package.json", import.meta.url))).version;
	const report = await diagnose({ run: () => "2.33.0",
		probe: async () => ({ expected: { checkout: "/different-tree" },
			instances: ["Dev One", "Dev Two"].map(name => ({ name, status: "running", version, verdict: "MATCH" })) }) });
	const loaded = report.checks.find(c => c.name === "Loaded modules");
	assert.equal(loaded.status, "warn");
	assert.match(loaded.detail, /different-tree/);
});

test("offline diagnosis still checks fixtures after a missing prerequisite and never probes servers", async () => {
	const calls = [];
	const report = await diagnose({ offline: true,
		probe() { calls.push("probe"); },
		run(file, args) {
			calls.push(...args);
			if (file === "git") throw new Error("missing git");
			if (file === "docker") return "2.30.0";
			return file === process.execPath ? '{"build":true,"why":"source changed"}' : "7.4";
		} });
	assert.equal(report.ok, false);
	assert.ok(report.checks.some(c => c.name === "Git" && c.status === "fail"));
	assert.ok(report.checks.some(c => c.name === "Fixtures" && c.status === "pass"));
	assert.deepEqual(report.checks.filter(c => c.status === "fail" && /ENOENT|undefined/.test(c.detail)), [], "A check reads something that is gone");
	assert.ok(report.checks.some(c => c.name === "Development build" && c.status === "warn"));
	assert.ok(!calls.includes("probe") && !calls.includes("inspect"));
});
