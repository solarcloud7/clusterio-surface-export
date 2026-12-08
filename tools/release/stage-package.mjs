// requires: a built plugin directory whose dist/web/manifest.json names the entry and whose dist/web/build-assets.json lists every asset of that build, and a new destination path outside it
// produces: a staged copy of the package containing only the current build's web assets, for npm pack
// does not: build, prune the live asset directory, or prove the staged package installs
import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export function stagePackage(source, destination) {
	source = resolve(source); destination = resolve(destination);
	assert.ok(!destination.startsWith(source + sep) && destination !== source, "package stage must be outside its source");
	assert.ok(!existsSync(destination), "package stage must be new");
	const manifest = JSON.parse(readFileSync(resolve(source, "dist/web/manifest.json"), "utf8"));
	assert.equal(typeof manifest?.main, "string", "web entry missing");
	const listed = JSON.parse(readFileSync(resolve(source, "dist/web/build-assets.json"), "utf8"));
	assert.ok(Array.isArray(listed) && listed.every(name => typeof name === "string"), "web asset list malformed");
	assert.ok(listed.includes(manifest.main), "web entry is not in the asset list");
	const assets = new Set(listed);
	for (const name of assets) {
		assert.match(name, /^static\/[A-Za-z0-9_./-]+$/);
		assert.ok(!name.split("/").some(part => part === "." || part === ".."), "unsafe web asset");
		assert.ok(lstatSync(resolve(source, "dist/web", name)).isFile(), `missing web asset: ${name}`);
	}
	cpSync(source, destination, { recursive: true, filter(path) {
		const name = relative(source, path).split(sep).join("/");
		if (name.split("/").includes("node_modules")) return false;
		if (!name.startsWith("dist/web/")) return true;
		const asset = name.slice("dist/web/".length);
		return asset === "manifest.json" || asset === "build-assets.json" || asset === ".prepare-build-stamp" || assets.has(asset)
			|| [...assets].some(file => file.startsWith(asset + "/"));
	} });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	assert.ok(process.argv.length === 4, "usage: node tools/release/stage-package.mjs <built-plugin-directory> <new-stage-directory>");
	stagePackage(process.argv[2], process.argv[3]);
}
