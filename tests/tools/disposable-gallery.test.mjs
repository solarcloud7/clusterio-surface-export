import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { runningIds, runProject } from "../../tools/tests/disposable-gallery.mjs";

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
		const compose = (action, ...options) => {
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

test("the Gallery child targets its private controller and hosts and refuses the development name", () => {
	const probe = name => spawnSync(process.execPath, ["--input-type=module", "-e", `
		import { CONTROLLER, HOSTS } from "${new URL("../../tools/shared/cluster-transport.mjs", import.meta.url)}";
		console.log(JSON.stringify([CONTROLLER, HOSTS[1].container, HOSTS[2].container]));
	`], { env: { ...process.env, SX_GALLERY_PROJECT: name }, encoding: "utf8" });
	const project = "sx-gallery-1234567890abcdef";
	assert.deepEqual(JSON.parse(probe(project).stdout), ["controller", "host-1", "host-2"].map(n => project + "-" + n));
	assert.notEqual(probe("surface-export").status, 0);
});
