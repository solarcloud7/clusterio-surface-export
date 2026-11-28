import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { MACHINE_PATH, reportJson, withoutCheckoutPath } from "../../tools/shared/portable-report.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const WINDOWS_ROOT = ["C:", "Users", "Example", "source", "Project"].join("\\");
const POSIX_ROOT = ["", "home", "example", "src", "project"].join("/");

test("every form of the checkout path leaves a serialized report", () => {
	for (const root of [WINDOWS_ROOT, POSIX_ROOT]) {
		const windows = root.includes("\\");
		const forward = root.replaceAll("\\", "/");
		const url = windows ? `file:///${forward}` : `file://${forward}`;
		const report = {
			stack: `Error: stopped\n    at work (${url}/tests/manual/run.mjs:41:49)\n    at ${forward}/tools/shared/lock.mjs:89:15`,
			artifact: `${root}${windows ? "\\" : "/"}ci-artifacts${windows ? "\\" : "/"}run`,
			nested: [{ cwd: windows ? root.toLowerCase() : root }],
			unrelated: "/clusterio/data/instances/Dev One",
		};
		const text = reportJson(report, 2, root);
		assert.ok(!MACHINE_PATH.test(text), text);
		const parsed = JSON.parse(text);
		assert.equal(parsed.stack, "Error: stopped\n    at work (<checkout>/tests/manual/run.mjs:41:49)\n    at <checkout>/tools/shared/lock.mjs:89:15");
		assert.equal(parsed.artifact, windows ? "<checkout>\\ci-artifacts\\run" : "<checkout>/ci-artifacts/run");
		assert.equal(parsed.nested[0].cwd, "<checkout>");
		assert.equal(parsed.unrelated, "/clusterio/data/instances/Dev One");
	}
});

test("text serialized twice, and text without the path, are handled", () => {
	const root = WINDOWS_ROOT;
	const twice = JSON.stringify(JSON.stringify({ file: `${root}\\result.json` }));
	assert.ok(!MACHINE_PATH.test(withoutCheckoutPath(twice, root)));
	assert.equal(withoutCheckoutPath("no path here", root), "no path here");
});

test("a real thrown error from this checkout serializes without this machine's path", () => {
	const text = reportJson({ error: new Error("probe").stack, artifact: fileURLToPath(new URL("./x.json", import.meta.url)) });
	assert.ok(!text.toLowerCase().includes(ROOT.replace(/[\\/]+$/, "").replaceAll("\\", "/").toLowerCase()), text);
	assert.match(JSON.parse(text).error, /<checkout>\/tests\/tools\/portable-report\.test\.mjs/);
});

test("no tracked file carries a home-directory path", () => {
	const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
	const offenders = [];
	for (const name of tracked) {
		if (/\.(png|jpe?g|ico|zip|tgz|woff2?|dat)$/i.test(name)) continue;
		const path = new URL(name.split("/").map(encodeURIComponent).join("/"), new URL("../../", import.meta.url));
		let stats;
		try { stats = statSync(path); }
		catch (error) { if (error.code === "ENOENT") continue; throw error; }
		if (!stats.isFile() || stats.size > 12 * 1024 * 1024) continue;
		const raw = readFileSync(path);
		const text = name.endsWith(".gz") ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
		const match = MACHINE_PATH.exec(text);
		if (match) offenders.push(`${name}: ${match[0]}`);
	}
	assert.deepEqual(offenders, [], "committed files must not name a home directory; write reports with tools/shared/portable-report.mjs");
});
