import assert from "node:assert/strict";
import test from "node:test";

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseTarget } from "../../tools/tests/testkit/live-probe.mjs";
import { questionCommand } from "../lab-gallery/reference-save.mjs";

test("an offline question reaches the game unchanged on one line", () => {
	const question = "-- say \"hi\" \\ \nreturn 'é', [[]]\t\r\n";
	const command = questionCommand(question);
	assert.doesNotMatch(command, /[\r\n]/);
	const sent = /load\("(.*?)","=question"\)/.exec(command)[1];
	assert.doesNotMatch(sent.replace(/\\\d{3}/g, ""), /["\\]/);
	assert.equal(Buffer.from(sent.replace(/\\(\d{3})/g, (_, n) => String.fromCharCode(n)), "latin1").toString("utf8"), question);
});

test("an offline probe without a question or with a bad wait explains its use and starts nothing", () => {
	const cli = fileURLToPath(new URL("../../tools/tests/testkit/cli.mjs", import.meta.url));
	for (const args of [[], ["--wait", "soon", "return 1"]]) {
		const result = spawnSync(process.execPath, [cli, "probe", "--offline", ...args], { encoding: "utf8" });
		assert.equal(result.status, 2);
		assert.match(result.stderr, /usage: probe --offline/);
	}
});

test("valid targets parse to typed parts", () => {
	assert.deepEqual(parseTarget("heat-pipe@43,-13:temperature"),
		{ entity: "heat-pipe", x: 43, y: -13, path: "temperature" });
	assert.deepEqual(parseTarget("burner-inserter@15,1:burner.currently_burning.name.name").path,
		"burner.currently_burning.name.name");
});

test("everything outside the safe charsets is rejected before any Lua exists", () => {
	assert.throws(() => parseTarget("x'; game.print('pwn@1,1:temperature"), /illegal characters|must look like/);
	assert.throws(() => parseTarget("heat-pipe@1,1:burner.remaining-burning-fuel"), /dotted identifier/);
	assert.throws(() => parseTarget("heat-pipe@1,1:a']..game.print('x"), /dotted identifier/);
	assert.throws(() => parseTarget("heat-pipe@1,1:" + Array(9).fill("a").join(".")), /deeper than 8/);
	assert.throws(() => parseTarget("heat-pipe@1e999x,2:temperature"), /must look like|finite/);
});
