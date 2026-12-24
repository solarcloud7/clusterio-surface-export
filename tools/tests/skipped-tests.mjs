#!/usr/bin/env node
// requires: Node 24. Run directly it also needs Lua 5.2 in SE_TEST_LUA, sh and a built plugin, as in run-lua-tests.ps1
// produces: as a test reporter, exit 1 for a skipped test that is not listed below and for a run without tests.
//           Run directly, the result of the tests that Windows skips because they need Lua or a POSIX shell
// does not: print the results of the tests, which the normal reporter beside it does
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const posix = path => path.replaceAll("\\", "/");

export const linuxTests = () => globSync("tests/**/*.test.mjs", { cwd: root }).map(posix)
	.filter(file => /process\.env\.SE_TEST_LUA|spawnSync\("sh"/.test(readFileSync(join(root, file), "utf8")));

// Every accepted reason to skip a test, where it is accepted, and what runs the test instead.
// CI has all the tools, so it has no entry.
const LISTED = [
	{ place: "local", reason: /\bLua\b|\bsh\b/, files: linuxTests, runsIn: "the Linux part of npm run verify" },
	{ place: "local", reason: /local build image|\bPython\b/, runsIn: "CI" },
	{ place: "linux part", reason: /\bpwsh\b/, runsIn: "npm run verify, outside its Linux part" },
];
const PLACES = ["ci", "local", "linux part"];

export const noUnlistedSkips = ["--test-reporter=spec", "--test-reporter-destination=stdout",
	"--test-reporter=" + import.meta.url, "--test-reporter-destination=stdout"];

export default async function* (events) {
	const place = process.env.SE_TEST_PLACE ?? (process.env.CI ? "ci" : "local");
	if (!PLACES.includes(place)) throw new Error("Unknown SE_TEST_PLACE " + place);
	const problems = [], expected = new Map();
	let ran = 0;
	for await (const { type, data } of events) {
		if (type !== "test:pass" && type !== "test:fail") continue;
		if (data.skip === undefined) { ran++; continue; }
		const file = posix(relative(root, data.file ?? ""));
		const entry = LISTED.find(listed => listed.place === place && listed.reason.test(data.skip) && (listed.files?.().includes(file) ?? true));
		if (entry) expected.set(entry, (expected.get(entry) ?? 0) + 1);
		else problems.push(`${data.name} (${file})\n  Error: skipped, but it has to run here. ${data.skip === true ? "There was no reason given" : "Reason: " + data.skip}`);
	}
	for (const [{ runsIn }, count] of expected) yield `Skipped here: ${count}. They run in ${runsIn}.\n`;
	if (!ran) problems.push("the tests\n  Error: no test ran");
	if (!problems.length) return;
	process.exitCode = 1;
	// The heading of the normal reporter, so that the handoff finds the cause.
	yield `\n✖ failing tests:\n\n${problems.map(problem => "✖ " + problem).join("\n")}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const files = linuxTests();
	if (!files.length) throw new Error("Found no test that needs Lua or a POSIX shell");
	process.exitCode = spawnSync(process.execPath, ["--test", ...noUnlistedSkips, ...files],
		{ cwd: root, stdio: "inherit", env: { ...process.env, SE_TEST_PLACE: "linux part" } }).status ?? 1;
}
