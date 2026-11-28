// canvas-bundle — compare the built web bundle against the one a page loaded.
// requires: dist/web/manifest.json and dist/web/build-assets.json, a playwright page with the plugin UI mounted
// produces: bundleOnDisk() (the entry file), chunksOnDisk() (the build's hashed JavaScript chunks),
//           entryInPage(page, stem) (the entry file the page requested, from its resource timing; null when the
//           page has a controlled clock, which empties resource timing), bundleInPage(page, stems) (the plugin
//           chunks the page preloaded, from its modulepreload links), assertPageMatchesDisk(page) — throws when
//           the requested entry is not the one on disk, or the page preloaded no chunk of this plugin or one
//           that the build on disk does not contain
// does not: identify WHY they differ, compare the entry on a page with a controlled clock, see a chunk the page
//           has not preloaded yet, or check any behaviour of either build
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../docker/seed-data/external_plugins/surface_export",
);

export function bundleOnDisk(pluginDirectory = process.env.SE_WEB_PLUGIN_DIR || PLUGIN_DIR) {
	const manifestPath = path.join(pluginDirectory, "dist/web/manifest.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const entry = manifest.main;
	if (!entry) {
		throw new Error(`no "main" entry in ${manifestPath} — has the web bundle been built with Vite?`);
	}
	return entry.split("/").pop();
}

export async function assertControllerBundle(base = process.env.SE_WEB_URL || "http://localhost:8080", {
	fetcher = fetch, expected = bundleOnDisk(),
} = {}) {
	const response = await fetcher(new URL("/api/plugins", base), { signal: AbortSignal.timeout(10000) });
	if (!response.ok) throw new Error(`Controller readiness: /api/plugins returned ${response.status}`);
	const plugins = await response.json();
	const plugin = plugins.find(p => p.name === "surface_export");
	const advertised = plugin?.web?.main;
	if (!plugin || plugin.enabled === false || plugin.loaded === false || !advertised || advertised.split("/").pop() !== expected) {
		throw new Error(`Controller bundle readiness: expected ${expected}, advertised ${advertised ?? "plugin unavailable"}. Run deploy.ps1 -Scope artifacts -Target web -RestartController.`);
	}
}

const HASHED = /^(.+)\.[a-f0-9]{16}\.js$/;

export function chunksOnDisk(pluginDirectory = process.env.SE_WEB_PLUGIN_DIR || PLUGIN_DIR) {
	const listPath = path.join(pluginDirectory, "dist/web/build-assets.json");
	const names = JSON.parse(readFileSync(listPath, "utf8")).map(name => name.split("/").pop()).filter(name => HASHED.test(name));
	if (!names.length) throw new Error(`no hashed JavaScript chunk in ${listPath} — has the web bundle been built?`);
	return names;
}

export async function bundleInPage(page, stems) {
	const preloaded = await page.evaluate(() => [...document.querySelectorAll('link[rel="modulepreload"]')]
		.map(link => new URL(link.href, location.href).pathname.split("/").pop()));
	return preloaded.filter(name => stems.includes(HASHED.exec(name)?.[1]));
}

export async function entryInPage(page, stem) {
	const requested = await page.evaluate(() => performance.getEntriesByType("resource")
		.map(entry => new URL(entry.name, location.href).pathname.split("/").pop()));
	return requested.filter(name => HASHED.exec(name)?.[1] === stem).at(-1) ?? null;
}

export async function assertPageMatchesDisk(page, { context = "canvas", pluginDirectory } = {}) {
	const disk = bundleOnDisk(pluginDirectory);
	const chunks = chunksOnDisk(pluginDirectory);
	const loaded = await bundleInPage(page, chunks.map(name => HASHED.exec(name)[1]));
	const entry = await entryInPage(page, HASHED.exec(disk)?.[1]);
	if (entry !== null && entry !== disk) {
		throw new Error(
			`${context}: the page is running a DIFFERENT build than the one on disk.\n`
			+ `  on disk (dist/web/manifest.json): ${disk}\n`
			+ `  requested by the page:            ${entry}\n`
			+ "Re-deploy (./tools/clusterio/deploy.ps1 -Scope artifacts -Target web -RestartController) and reload.",
		);
	}
	if (!loaded.length || loaded.some(name => !chunks.includes(name))) {
		throw new Error(
			`${context}: the page is running a DIFFERENT build than the one on disk.\n`
			+ `  on disk (dist/web/build-assets.json): ${chunks.join(", ")}\n`
			+ `  preloaded by the page:                ${loaded.join(", ") || "(no chunk of this plugin)"}\n`
			+ "Every measurement from this page describes code you are not looking at. Re-deploy "
			+ "(./tools/clusterio/deploy.ps1 -Scope artifacts -Target web -RestartController) and "
			+ "reload — and if the mismatch persists, someone else is deploying into this cluster.",
		);
	}
	return disk;
}
