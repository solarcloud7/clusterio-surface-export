import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import { webPlugins } from "../vite.config.js";
import { publishWebAssets } from "./web-assets.mjs";

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_REQUIRE = "in an environment that doesn't expose the `require` function";

export async function assertNoRuntimeRequire(staging) {
	const directory = join(staging, "static");
	for (const name of await readdir(directory)) {
		if (!name.endsWith(".js")) continue;
		if ((await readFile(join(directory, name), "utf8")).includes(RUNTIME_REQUIRE)) {
			throw new Error(`static/${name} calls require() for a module the web interface provides; `
				+ "the browser has no require, so the plugin would fail to load");
		}
	}
}

export async function buildWeb({ root = pluginDir, destination = join(root, "dist/web"), logLevel = "warn", plugins } = {}) {
	root = resolve(root);
	const dist = join(root, "dist");
	await mkdir(dist, { recursive: true });
	const staging = await mkdtemp(join(dist, "web-build-"));
	try {
		await build({ root, configFile: false, logLevel, plugins: plugins?.(staging) ?? webPlugins({ root, outDir: staging }) });
		await assertNoRuntimeRequire(staging);
		return await publishWebAssets(staging, destination);
	} finally {
		if (dirname(staging) !== dist || !staging.startsWith(dist + sep + "web-build-")) throw new Error("Invalid web staging directory");
		await rm(staging, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const manifest = await buildWeb({ logLevel: "info" });
	console.log(`web entry ${manifest.main}`);
}