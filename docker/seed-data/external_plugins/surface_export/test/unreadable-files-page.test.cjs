"use strict";

// What an administrator reads on the page about a file that the controller cannot read.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const PROBLEM = { file: "surface_export_transaction_logs.json", title: "The controller could not read surface_export_transaction_logs.json",
	description: "It holds the details of transfers. Repair the file." };
let vite, cacheDir, render;

before(async () => {
	const { createServer } = await import("vite");
	cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "se-page-"));
	vite = await createServer({ root: path.join(__dirname, ".."), configFile: false, logLevel: "error", appType: "custom", cacheDir,
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true }, ssr: { noExternal: ["@clusterio/web_ui"] },
		// The account is the only thing these components take from Clusterio's web interface.
		plugins: [{ name: "account", enforce: "pre", resolveId: id => id === "@clusterio/web_ui" ? "\0account" : null,
			load: id => id === "\0account" ? "export const useAccount = () => ({ hasPermission: () => true });" : null }] });
	const { createElement } = await import("react");
	const { renderToStaticMarkup } = await import("react-dom/server");
	render = async (file, props) => {
		const html = renderToStaticMarkup(createElement((await vite.ssrLoadModule(file)).default, props));
		assert.ok(html.length > 50, "nothing was rendered");
		return html.replaceAll(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replaceAll(/\s+/g, " ");
	};
});
after(async () => {
	await vite?.close();
	await fs.rm(cacheDir, { recursive: true, force: true });
});

const instance = { instanceId: 1, instanceName: "Nauvis", connected: true, status: "running", platforms: [] };
const tree = extra => ({ tree: { forceName: "player", hosts: [], unassignedInstances: [instance], fileProblems: [], revision: 1, generatedAt: 1, ...extra } });

test("a file problem stands above the tabs with its name, its effect and the next step", async () => {
	const text = await render("/web/RecoveryWarnings.tsx", { state: tree({ fileProblems: [PROBLEM], unassignedInstances: [{ ...instance, status: "stopped" }] }) });
	assert.ok(text.includes(PROBLEM.title));
	assert.ok(text.includes(PROBLEM.description));
	assert.ok(!(await render("/web/RecoveryWarnings.tsx", { state: tree({ unassignedInstances: [{ ...instance, status: "stopped" }] }) })).includes("could not"));
});

test("a blocked server shows the reason that names the file", async () => {
	const error = `The startup check of this server is unavailable. ${PROBLEM.title}.`;
	assert.ok((await render("/web/RecoveryWarnings.tsx", { state: tree({ unassignedInstances: [{ ...instance, recovery: { state: "blocked", error } }] }) })).includes(error));
});

const row = { transferId: "1:job", platformName: "ship 3", status: "completed", operationType: "transfer", exportId: "1:job", downloadable: false, restorable: false };
const detail = { transferInfo: null, summary: null, events: [], detailRetained: false };

test("a detail that could not be read is not shown as expired", async () => {
	const unreadable = await render("/web/logs/TransferDetail.tsx", { row, detail: { ...detail, detailUnreadable: PROBLEM.title } });
	assert.match(unreadable, /Detailed evidence could not be read/);
	assert.ok(unreadable.includes(PROBLEM.title));
	assert.doesNotMatch(unreadable, /expired/i);
	assert.match(await render("/web/logs/TransferDetail.tsx", { row, detail }), /Detailed evidence has expired/);
});

test("the downloaded report says that the detail could not be read", async () => {
	const { diagnosticReport } = await vite.ssrLoadModule("/web/logs/evidence.ts");
	assert.equal(diagnosticReport(row, { ...detail, detailUnreadable: PROBLEM.title }).detailRetention, "unreadable");
	assert.equal(diagnosticReport(row, detail).detailRetention, "summary-only");
});
