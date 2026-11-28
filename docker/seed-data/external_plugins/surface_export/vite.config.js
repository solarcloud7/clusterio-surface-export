import { defineConfig, esmExternalRequirePlugin } from "vite";
import { clusterioPlugin, sharedModules } from "@clusterio/web_ui/vite.mjs";

export function immutableAssets({ outDir = "dist/web-build" } = {}) {
	return {
		name: "surface-export:immutable-assets",
		config() {
			return {
				build: {
					outDir,
					emptyOutDir: true,
					rolldownOptions: {
						output: {
							entryFileNames: "static/[name].[hash:16].js",
							chunkFileNames: "static/[name].[hash:16].js",
							assetFileNames: "static/[name].[hash:16][extname]",
							hashCharacters: "hex",
						},
					},
				},
			};
		},
	};
}

export function sharedModuleRequires() {
	return [
		esmExternalRequirePlugin({ external: sharedModules }),
		{
			name: "surface-export:shared-module-requires",
			configResolved(config) {
				config.build.rolldownOptions.external = [];
			},
		},
	];
}

export function webPlugins({ root = process.cwd(), outDir } = {}) {
	return [
		clusterioPlugin({ root }),
		...sharedModuleRequires(),
		immutableAssets({ outDir }),
	];
}

export default defineConfig({
	plugins: webPlugins(),
});