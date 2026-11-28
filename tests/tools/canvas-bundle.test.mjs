import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPageMatchesDisk, bundleOnDisk, chunksOnDisk } from "../../tools/surface-export/canvas-bundle.mjs";

const ENTRY = "surface-export.aaaaaaaaaaaaaaaa.js", WEB = "web.bbbbbbbbbbbbbbbb.js", APP = "app.cccccccccccccccc.js";

function build(t) {
	const pluginDirectory = mkdtempSync(join(tmpdir(), "canvas-bundle-"));
	t.after(() => rmSync(pluginDirectory, { recursive: true, force: true }));
	mkdirSync(join(pluginDirectory, "dist/web"), { recursive: true });
	writeFileSync(join(pluginDirectory, "dist/web/manifest.json"), JSON.stringify({ main: `static/${ENTRY}` }));
	writeFileSync(join(pluginDirectory, "dist/web/build-assets.json"), JSON.stringify(
		[ENTRY, WEB, `${WEB}.map`, APP, "web.dddddddddddddddd.css", "gateway.eeeeeeeeeeeeeeee.png"].map(name => `static/${name}`)));
	return pluginDirectory;
}

const page = ({ preloaded, requested }) => ({
	evaluate: async callback => String(callback).includes("modulepreload") ? preloaded : requested,
});

test("the build on disk is read from the manifest and the asset list", t => {
	const pluginDirectory = build(t);
	assert.equal(bundleOnDisk(pluginDirectory), ENTRY);
	assert.deepEqual(chunksOnDisk(pluginDirectory), [ENTRY, WEB, APP]);
});

test("a page that requested the entry on disk and preloaded its chunks matches", async t => {
	const pluginDirectory = build(t);
	const other = ["global_chat-DeF1cHUO.js", "main-Cy9ltY1Z.js"];
	assert.equal(await assertPageMatchesDisk(page({ preloaded: [WEB, APP, ...other], requested: [...other, ENTRY, WEB] }), { pluginDirectory }), ENTRY);
});

test("a page that requested another entry is refused even when its preloaded chunks are current", async t => {
	const pluginDirectory = build(t);
	await assert.rejects(assertPageMatchesDisk(page({ preloaded: [WEB, APP], requested: ["surface-export.ffffffffffffffff.js", WEB] }), { pluginDirectory, context: "probe" }),
		/probe: the page is running a DIFFERENT build[\s\S]*requested by the page:\s+surface-export\.ffffffffffffffff\.js/);
});

test("with a controlled clock the preloaded chunks decide, and a stale or absent chunk is refused", async t => {
	const pluginDirectory = build(t);
	assert.equal(await assertPageMatchesDisk(page({ preloaded: [WEB, APP], requested: [] }), { pluginDirectory }), ENTRY);
	await assert.rejects(assertPageMatchesDisk(page({ preloaded: ["web.0000000000000000.js", APP], requested: [] }), { pluginDirectory }),
		/preloaded by the page:\s+web\.0000000000000000\.js, app\.cccccccccccccccc\.js/);
	await assert.rejects(assertPageMatchesDisk(page({ preloaded: ["global_chat-DeF1cHUO.js"], requested: [] }), { pluginDirectory }), /no chunk of this plugin/);
});
