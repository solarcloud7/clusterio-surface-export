// Run separately after npm pack. The ordinary unit suite needs only the Node build.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("the npm tarball loads every Node entrypoint and includes the web and Lua payloads", async t => {
	// Resolve peers from the plugin installation, but load application code only from the archive.
	const dir = await mkdtemp(join(import.meta.dirname, "../.packed-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	execFileSync("tar", ["-xzf", process.argv[2], "-C", dir]);
	const root = join(dir, "package");
	const json = async name => JSON.parse(await readFile(join(root, name), "utf8"));
	const pkg = await json("package.json");
	assert.equal(pkg.name, "@solarcloud7/plugin-surface-export");
	assert.equal(pkg.main, "dist/node/index.js");
	const main = createRequire(import.meta.url).resolve(root);
	assert.equal(main, join(root, pkg.main));
	const { plugin } = await import(pathToFileURL(main));
	assert.equal(plugin.name, "surface_export");
	for (const role of ["controller", "instance", "ctl", "migration"]) {
		const entry = plugin[role + "Entrypoint"];
		assert.match(entry, /^dist\/node\/.+\.js$/, role);
		const file = resolve(root, entry);
		assert.ok(file.startsWith(join(root, "dist/node") + sep), entry);
		const loaded = await import(pathToFileURL(file));
		assert.equal(typeof loaded.default, "function", entry);
	}

	const manifest = await json("dist/web/manifest.json");
	const assets = await json("dist/web/build-assets.json");
	assert.equal(plugin.webEntrypoint, "./web");
	assert.match(manifest.main, /^static\/.+\.js$/);
	assert.ok(Array.isArray(assets) && assets.includes(manifest.main), manifest.main);
	for (const name of Object.values(manifest)) assert.ok(assets.includes(name), name);
	const mod = await json("module/module.json");
	assert.equal(mod.name, plugin.name);
	assert.equal(mod.version, pkg.version);
	assert.ok(Array.isArray(mod.load) && mod.load.includes("control.lua"));
	for (const [folder, names] of [["dist/web", assets], ["module", mod.load]]) {
		for (const name of names) {
			const file = resolve(root, folder, name);
			assert.ok(file.startsWith(join(root, folder) + sep), name);
			const info = await stat(file);
			assert.ok(info.isFile() && info.size > 0, name);
		}
	}
});
