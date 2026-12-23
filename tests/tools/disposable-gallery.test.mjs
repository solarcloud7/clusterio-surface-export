import { EventEmitter } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { breakRestoration, copySeedFiles, requireTrackedSeed, runningIds, runProject } from "../../tools/tests/disposable-gallery.mjs";

test("staging respects added and deleted plugin files without copying unrelated services", t => {
	const root = mkdtempSync(join(tmpdir(), "sx-stage-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const plugin = "external_plugins/surface_export";
	const put = path => {
		const file = join(root, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "fixture");
	};
	const git = (...args) => execFileSync("git", args, { cwd: root });
	git("init", "-q");
	put(plugin + "/old.lua");
	put("external_plugins/other/file.lua");
	put("hosts/host-1/test/instance.json");
	git("add", ".");
	rmSync(join(root, plugin, "old.lua"));
	put(plugin + "/new.lua");
	put("controller/private.txt");
	const out = join(root, "staged");
	copySeedFiles(root, out);
	assert.equal(readFileSync(join(out, plugin, "new.lua"), "utf8"), "fixture");
	assert.equal(readFileSync(join(out, "hosts/host-1/test/instance.json"), "utf8"), "fixture");
	assert.ok(!existsSync(join(out, plugin, "old.lua")));
	assert.ok(!existsSync(join(out, "external_plugins/other")));
	assert.ok(!existsSync(join(out, "controller/private.txt")));
	assert.throws(() => requireTrackedSeed(root), /Add or ignore controller\/private\.txt/);
	git("add", "controller");
	requireTrackedSeed(root);
});

test("only a unique pair of running servers is linked, in seed order", () => {
	const names = ["west", "east"];
	const one = { id: 4, name: "west", status: "running" };
	const two = { id: 6, name: "east", status: "running" };
	assert.deepEqual(runningIds([two, one], names), [4, 6]);
	for (const rows of [[one], [one, one], [one, two, one], [one, { ...two, id: 4 }],
		[one, { ...two, status: "starting" }]]) assert.equal(runningIds(rows, names), null);
});

test("partial startup and failed transfers both release disposable volumes and still fail the run", async () => {
	for (const failure of ["up", "transfer", "down"]) {
		const calls = [];
		const compose = async (action, ...options) => {
			await turn();
			calls.push(action);
			if (action === "down") assert.ok(options.includes("--volumes"));
			if (failure === action) throw new Error(failure);
		};
		await assert.rejects(runProject(compose, async () => {
			calls.push("transfer");
			if (failure === "transfer") throw new Error(failure);
		}), new RegExp(failure));
		assert.deepEqual(calls, failure === "up" ? ["up", "down"] : ["up", "transfer", "down"]);
	}
});

test("interrupting Gallery at any point tears down the project before returning", async () => {
	for (const point of ["up", "transfer", "down"]) {
		const events = new EventEmitter();
		const calls = [];
		const reach = async action => {
			const hit = action === point && !calls.includes(action);
			if (hit) events.emit("SIGINT");
			await turn();
			calls.push(action);
			if (hit && action === "down") throw new Error("teardown killed");
		};
		await assert.rejects(runProject(reach, async signal => {
			await reach("transfer");
			assert.equal(signal.aborted, point === "transfer");
		}, events), /interrupted/);
		assert.deepEqual(calls, { up: ["up", "down"], transfer: ["up", "transfer", "down"], down: ["up", "transfer", "down", "down"] }[point]);
		assert.equal(events.listenerCount("SIGINT"), 0);
	}
});

test("the Gallery child targets its private controller and hosts and refuses the development name", () => {
	const probe = name => spawnSync(process.execPath, ["--input-type=module", "-e", `
		import { CONTROLLER, HOSTS } from "${new URL("../../tools/shared/cluster-transport.mjs", import.meta.url)}";
		console.log(JSON.stringify([CONTROLLER, HOSTS[1].container, HOSTS[2].container]));
	`], { env: { ...process.env, SX_GALLERY_PROJECT: name }, encoding: "utf8" });
	const project = "sx-gallery-1234567890abcdef";
	assert.deepEqual(JSON.parse(probe(project).stdout), ["controller", "host-1", "host-2"].map(n => project + "-" + n));
	assert.notEqual(probe("surface-export").status, 0);
});

test("the suite refuses to run on the development servers", () => {
	const suite = fileURLToPath(new URL("../integration/gallery-suite/run-tests.mjs", import.meta.url));
	// No PATH, so a broken refusal still cannot reach Docker.
	const env = { ...process.env, PATH: "", Path: "", SX_GALLERY_PROJECT: undefined, GITHUB_ACTIONS: undefined, RUNNER_ENVIRONMENT: undefined };
	for (const values of [{}, { GITHUB_ACTIONS: "true" }, { RUNNER_ENVIRONMENT: "github-hosted" }]) {
		const refused = spawnSync(process.execPath, [suite], { env: { ...env, ...values }, encoding: "utf8" });
		assert.equal(refused.status, 1);
		assert.match(refused.stderr, /own servers\. Use npm run gallery/);
	}
});

test("the isolated fault preserves restoration and cannot be applied twice or to an ambiguous site", () => {
	const call = "  apply_simple_restore_rules(entity, data)";
	const body = "local function restore(entity, data)\n" + call + "\nend";
	const changed = breakRestoration(body);
	assert.ok(changed.startsWith(body.slice(0, -3)), "restore must still run before the injected fault");
	assert.throws(() => breakRestoration(changed));
	assert.throws(() => breakRestoration(""));
	assert.throws(() => breakRestoration(body + "\n" + body));
});
