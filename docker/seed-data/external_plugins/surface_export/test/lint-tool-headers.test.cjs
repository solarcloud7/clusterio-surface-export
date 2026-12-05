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

test("a shebang, a process.argv read or a non-JavaScript script outside tools/shared makes an entry point", async () => {
	const { isEntryPoint } = await import(scriptUrl);
	assert.equal(isEntryPoint("tools/a/run.mjs", "#!/usr/bin/env node\nconsole.log(1);\n"), true);
	assert.equal(isEntryPoint("tools/a/run.mjs", "if (process.argv[1]) main();\n"), true);
	assert.equal(isEntryPoint("tools/a/child.cjs", "const role = process.argv[2];\n"), true);
	assert.equal(isEntryPoint("tools/a/script.ps1", "Write-Host 'hi'\n"), true);
	assert.equal(isEntryPoint("tools/a/helper.sh", "set -eu\n"), true);
	assert.equal(isEntryPoint("tools/a/deploy.py", "print(1)\n"), true);
	assert.equal(isEntryPoint("tools/shared/rebase.ps1", "param(\n    [string]$Base\n)\n"), true);
	assert.equal(isEntryPoint("tools/shared/tool.ps1", "[CmdletBinding()]\nparam()\n"), true);
	assert.equal(isEntryPoint("tools\\shared\\cli.mjs", "#!/usr/bin/env node\n"), true);
});

test("imported JavaScript modules and dot-sourced tools/shared PowerShell are exempt libraries", async () => {
	const { isEntryPoint } = await import(scriptUrl);
	assert.equal(isEntryPoint("tools/tests/testkit/path-oracle.mjs", "export function resolvePath() {}\n"), false);
	assert.equal(isEntryPoint("tools/shared/zip-read.cjs", "module.exports = {};\n"), false);
	assert.equal(isEntryPoint("tools/shared/utils.ps1", "function Get-Thing {\n    param([string]$Name)\n}\n"), false);
	assert.equal(isEntryPoint("tools\\shared\\lock.ps1", "function Invoke-Lock {}\n"), false);
});

const ALL = ["requires:", "produces:", "does not:"];

test("the header is the three markers on comment lines or in an exported contract within the first 40 lines", async () => {
	const { missingMarkers } = await import(scriptUrl);
	assert.deepEqual(missingMarkers("tools/a.mjs", `#!/usr/bin/env node\n${HEADER}main();\n`), []);
	assert.deepEqual(missingMarkers("tools/a.ps1", "# requires: Docker\n#           more\n# produces: output\n# does not: restart\nparam()\n"), []);
	assert.deepEqual(missingMarkers("tools/a.py", "#!/usr/bin/env python3\n# requires: a key\n# produces: a release\n# does not: deploy\n"), []);
	assert.deepEqual(missingMarkers("tools/a.mjs", "export const contract = { requires: [\"Docker\"], produces: [\"report\"],\n\t\"does not\": [\"deploy\"] };\n"), []);
	assert.deepEqual(missingMarkers("tools/a.mjs", "export const contract = {\n\trequires: [\"Docker\"],\n\tproduces: [\"report\"],\n\t\"does not\": [\"deploy\"],\n};\n"), []);
	assert.deepEqual(missingMarkers("tools/a.cjs", "const role = process.argv[2];\nmodule.exports.contract = { requires: [\"image\"],\n  produces: [\"result\"], \"does not\": [\"network\"] };\n"), []);
	assert.deepEqual(missingMarkers("tools/a.mjs", "// requires: a cluster\n// produces: a report\nmain();\n"), ["does not:"]);
	assert.deepEqual(missingMarkers("tools/a.ps1", "#Requires -Version 7.3\nparam()\n"), ALL);
	assert.deepEqual(missingMarkers("tools/a.mjs", `${"\n".repeat(40)}${HEADER}`), ALL);
	assert.deepEqual(missingMarkers("tools/a.mjs", `${"\n".repeat(36)}${HEADER}`), []);
	assert.deepEqual(missingMarkers("tools/a.mjs", `${"\n".repeat(40)}export const contract = { requires: ["a"], produces: ["b"], "does not": ["c"] };\n`), ALL);
});

test("a marker with no text after it does not count", async () => {
	const { missingMarkers } = await import(scriptUrl);
	assert.deepEqual(missingMarkers("tools/a.mjs", "// requires:\n// produces:   \n// does not: x\n"), ["requires:", "produces:"]);
	assert.deepEqual(missingMarkers("tools/a.ps1", "# requires:\n# produces: y\n# does not:\t\n"), ["requires:", "does not:"]);
	assert.deepEqual(missingMarkers("tools/a.mjs", "export const contract = { requires: [], produces: [\"\"], \"does not\": [\" \"] };\n"), ALL);
	assert.deepEqual(missingMarkers("tools/a.mjs", "export const contract = { requires: [\"a\"], produces: \"b\", \"does not\": [\"c\"] };\n"), []);
});

test("a marker in code does not count", async () => {
	const { missingMarkers } = await import(scriptUrl);
	assert.deepEqual(missingMarkers("tools/a.mjs", "const spec = { requires: [\"a\"], produces: [\"b\"], \"does not\": [\"c\"] };\n"), ALL);
	assert.deepEqual(missingMarkers("tools/a.mjs", "const text = \"requires: a\";\nconst more = 'produces: b';\nlog(`does not: c`);\n"), ALL);
	assert.deepEqual(missingMarkers("tools/a.ps1", "$requires = 'requires: a'\nWrite-Host \"produces: b\"\n$x = @{ 'does not' = 'c' }\n"), ALL);
	assert.deepEqual(missingMarkers("tools/a.mjs", "# requires: a\n# produces: b\n# does not: c\n"), ALL);
	assert.deepEqual(missingMarkers("tools/a.ps1", "// requires: a\n// produces: b\n// does not: c\n"), ALL);
});

test("a marker inside comment prose does not count", async () => {
	const { missingMarkers } = await import(scriptUrl);
	assert.deepEqual(missingMarkers("tools/a.mjs", "// This tool requires: a cluster, produces: a report, and does not: change state.\n"), ALL);
	assert.deepEqual(missingMarkers("tools/a.ps1", "# Note that it requires: Docker\n# and also produces: output\n# but does not: restart\n"), ALL);
	assert.deepEqual(missingMarkers("tools/a.mjs", "const x = 1; // requires: a\nconst y = 2; // produces: b\nconst z = 3; // does not: c\n"), ALL);
});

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
