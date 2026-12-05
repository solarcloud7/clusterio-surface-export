import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decodePng, encodePng } from "../../tools/surface-export/downscale-icon.mjs";

const script = fileURLToPath(new URL("../../tools/surface-export/downscale-icon.mjs", import.meta.url));

function fixture(t) {
	const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "downscale-icon-")));
	assert.ok(root.startsWith(realpathSync.native(tmpdir()) + path.sep));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const input = path.join(root, "in.png");
	writeFileSync(input, encodePng(16, 16, Buffer.alloc(16 * 16 * 4, 200)));
	return { input, output: path.join(root, "out.png") };
}

function run(args) {
	return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 15000 });
}

test("downscale-icon accepts the factor as --factor N and as --factor=N", t => {
	const { input, output } = fixture(t);
	for (const args of [[input, output, "--factor", "4"], ["--factor", "4", input, output], [input, output, "--factor=4"]]) {
		rmSync(output, { force: true });
		const result = run(args);
		assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
		const reduced = decodePng(readFileSync(output), output);
		assert.deepEqual([reduced.width, reduced.height], [4, 4], args.join(" "));
	}
});

test("downscale-icon uses factor 8 when no factor is given", t => {
	const { input, output } = fixture(t);
	const result = run([input, output]);
	assert.equal(result.status, 0, result.stderr);
	const reduced = decodePng(readFileSync(output), output);
	assert.deepEqual([reduced.width, reduced.height], [2, 2]);
});

test("downscale-icon rejects an unknown or malformed flag with a usage error and writes nothing", t => {
	const { input, output } = fixture(t);
	for (const flags of [["--factr=4"], ["--Factor=2"], ["--factor"], ["--factor="], ["--factor=abc"], ["--factor=0x8"],
		["--factor", "-4"], ["--factor=1"], ["--fast"]]) {
		const result = run([input, output, ...flags]);
		assert.equal(result.status, 2, `${flags.join(" ")}: ${result.stdout}`);
		assert.match(result.stderr, /usage: downscale-icon\.mjs/, flags.join(" "));
		assert.equal(existsSync(output), false, flags.join(" "));
	}
});

test("downscale-icon --verify refuses other arguments", () => {
	for (const extra of [["--factor", "4"], ["--bogus"], ["in.png"]]) {
		const result = run(["--verify", ...extra]);
		assert.equal(result.status, 2, `${extra.join(" ")}: ${result.stdout}`);
		assert.match(result.stderr, /usage: downscale-icon\.mjs/);
	}
});
