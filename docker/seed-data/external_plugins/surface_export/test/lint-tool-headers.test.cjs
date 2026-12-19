"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const scriptUrl = pathToFileURL(path.join(__dirname, "..", "scripts", "lint-tool-headers.mjs")).href;
const HEADER = "// requires: a cluster\n// produces: a report\n// does not: change state\n";

function tree(t, files) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lint-tool-headers-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	for (const [name, source] of Object.entries(files)) {
		const file = path.join(root, "tools", name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, source);
	}
	return root;
}

test("the scan reports entry points without a header and ignores libraries and non-script files", async (t) => {
	const { scanTools } = await import(scriptUrl);
	const root = tree(t, {
		"clusterio/headed.mjs": `#!/usr/bin/env node\n${HEADER}`,
		"clusterio/bare.ps1": "param([string]$Target)\n",
		"surface-export/partial.mjs": "// requires: x\n// produces: y\nif (process.argv[1]) run();\n",
		"shared/library.mjs": "export const value = 1;\n",
		"shared/library.ps1": "function Get-Value {\n    param()\n}\n",
		"tests/fixture.json": "{}",
		"tests/scenario.lua": "return 1\n",
		"clusterio/node_modules/dep/cli.js": "#!/usr/bin/env node\n",
	});
	const result = scanTools(root);
	assert.equal(result.files, 5);
	assert.deepEqual(result.entryPoints.sort(), ["tools/clusterio/bare.ps1", "tools/clusterio/headed.mjs", "tools/surface-export/partial.mjs"]);
	assert.deepEqual(result.violations.sort((a, b) => a.file.localeCompare(b.file)), [
		{ file: "tools/clusterio/bare.ps1", missing: ["requires:", "produces:", "does not:"] },
		{ file: "tools/surface-export/partial.mjs", missing: ["does not:"] },
	]);
});
