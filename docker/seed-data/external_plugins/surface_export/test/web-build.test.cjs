const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");

test("real Vite builds cannot clean published assets, including on compilation failure", async t => {
	const { buildWeb } = await import("../scripts/build-web.mjs");
	const { build } = await import("vite");
	const { clusterioPlugin } = await import("@clusterio/web_ui/vite.mjs");
	const { immutableAssets, webPlugins } = await import("../vite.config.js");
	const root = await fs.mkdtemp(path.join(tmpdir(), "surface-vite-"));
	t.after(async () => {
		assert.equal(path.dirname(root), path.resolve(tmpdir()));
		await fs.rm(root, { recursive: true, force: true });
	});
	const entry = path.join(root, "index.js"), destination = path.join(root, "published");
	await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "@fixture/plugin-web-build", version: "1.0.0" }));

	const baseline = path.join(root, "direct-build");
	await fs.mkdir(path.join(baseline, "static"), { recursive: true });
	const cachedAsset = path.join(baseline, "static/cached.1111111111111111.js");
	await fs.writeFile(cachedAsset, "cached client still needs this");
	await fs.writeFile(entry, 'export const marker = "baseline";');
	await build({ root, configFile: false, logLevel: "silent", plugins: webPlugins({ root, outDir: baseline }) });
	await assert.rejects(fs.readFile(cachedAsset), { code: "ENOENT" });

	await fs.writeFile(entry, 'export const marker = "first";');
	const first = await buildWeb({ root, destination, logLevel: "silent" });
	assert.match(first.main, /^static\/web-build\.[a-f0-9]{16}\.js$/);
	const firstPath = path.join(destination, first.main);
	const firstBytes = await fs.readFile(firstPath);
	const firstAssets = JSON.parse(await fs.readFile(path.join(destination, "build-assets.json"), "utf8"));
	assert.ok(firstAssets.includes(first.main));
	for (const name of firstAssets) {
		assert.match(path.basename(name), /(?:^|\.)[a-f0-9]{16}\./, name);
		await fs.access(path.join(destination, name));
	}

	await fs.writeFile(entry, '// comment-only edit\nexport const marker = "first";');
	const commentOnly = await buildWeb({ root, destination, logLevel: "silent" });
	assert.equal(commentOnly.main, first.main);
	assert.deepEqual(await fs.readFile(firstPath), firstBytes);

	await fs.writeFile(entry, 'export const marker = "second";');
	const second = await buildWeb({ root, destination, logLevel: "silent" });
	assert.notEqual(second.main, first.main);
	assert.deepEqual(await fs.readFile(firstPath), firstBytes);
	const secondAssets = JSON.parse(await fs.readFile(path.join(destination, "build-assets.json"), "utf8"));
	assert.ok(secondAssets.includes(second.main) && !secondAssets.includes(first.main));
	const published = await Promise.all(secondAssets.filter(name => name.endsWith(".js"))
		.map(name => fs.readFile(path.join(destination, name), "utf8")));
	assert.ok(published.some(text => text.includes("second")));

	const manifest = await fs.readFile(path.join(destination, "manifest.json"));
	const assetList = await fs.readFile(path.join(destination, "build-assets.json"));
	await fs.writeFile(entry, "export const = invalid javascript {{{");
	await assert.rejects(buildWeb({ root, destination, logLevel: "silent" }));
	assert.deepEqual(await fs.readFile(path.join(destination, "manifest.json")), manifest);
	assert.deepEqual(await fs.readFile(path.join(destination, "build-assets.json")), assetList);
	assert.deepEqual(await fs.readFile(firstPath), firstBytes);
	assert.deepEqual((await fs.readdir(path.join(root, "dist"))).filter(name => name.startsWith("web-build-")), []);

	await fs.writeFile(path.join(root, "legacy.cjs"), 'module.exports = require("react").version;');
	await fs.writeFile(entry, 'import version from "./legacy.cjs";\nexport const marker = "third " + version;');
	const third = await buildWeb({ root, destination, logLevel: "silent" });
	const thirdAssets = JSON.parse(await fs.readFile(path.join(destination, "build-assets.json"), "utf8"));
	const thirdCode = (await Promise.all(thirdAssets.filter(name => name.endsWith(".js"))
		.map(name => fs.readFile(path.join(destination, name), "utf8")))).join("\n");
	assert.match(thirdCode, /from\s*"react"/);
	assert.ok(!thirdCode.includes("expose the `require` function"));
	await assert.rejects(buildWeb({ root, destination, logLevel: "silent",
		plugins: staging => [clusterioPlugin({ root }), immutableAssets({ outDir: staging })] }),
	/calls require\(\) for a module the web interface provides/);
	assert.deepEqual(JSON.parse(await fs.readFile(path.join(destination, "manifest.json"), "utf8")), third);
});
