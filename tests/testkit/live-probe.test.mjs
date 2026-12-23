import assert from "node:assert/strict";
import test from "node:test";

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { questionCommand } from "../lab-gallery/reference-save.mjs";

test("an offline question reaches the game unchanged on one line", () => {
	const question = "-- say \"hi\" \\ \nreturn 'é', [[]]\t\r\n";
	const command = questionCommand(question);
	assert.doesNotMatch(command, /[\r\n]/);
	const sent = /load\("(.*?)","=question"\)/.exec(command)[1];
	assert.doesNotMatch(sent.replace(/\\\d{3}/g, ""), /["\\]/);
	assert.equal(Buffer.from(sent.replace(/\\(\d{3})/g, (_, n) => String.fromCharCode(n)), "latin1").toString("utf8"), question);
});

test("a probe without --offline, without a question or with a bad wait explains its use and starts nothing", () => {
	const cli = fileURLToPath(new URL("../../tools/tests/testkit/cli.mjs", import.meta.url));
	for (const args of [["return 1"], ["--offline"], ["--offline", "--wait", "soon", "return 1"]]) {
		const result = spawnSync(process.execPath, [cli, "probe", ...args], { encoding: "utf8" });
		assert.equal(result.status, 2);
		assert.match(result.stderr, /usage: probe --offline/);
	}
});
