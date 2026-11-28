"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const lib = require("@clusterio/lib");
const { CommandOutput } = require("@clusterio/ctl");
const messages = require("../dist/node/messages.js");
const control = require("../dist/node/control.js");

function commands() {
	const root = new lib.CommandTree({ name: "root", description: "clusterioctl" });
	control.addCommands(root);
	const tree = root.subCommands.get("cluster-pause");
	return new Map([...tree.subCommands.values()].map(command => [command.name, command]));
}

async function run(name, reply, format) {
	const sent = [], printed = [];
	const output = new CommandOutput(format);
	const log = console.log;
	console.log = line => printed.push(line);
	try {
		await commands().get(name).run({ watch: false }, { output, sendTo: async (target, message) => { sent.push({ target, message }); return reply; } });
		output.finish();
	} finally { console.log = log; }
	return { sent, printed };
}

test("status, pause and resume print one result through the ctl output, with no success line after it", async () => {
	const reply = { phase: "running", holds: [], paused: [] };
	for (const [name, Request, action] of [
		["status", messages.ClusterPauseStatusRequest],
		["pause", messages.ClusterPauseControlRequest, "pause"],
		["resume", messages.ClusterPauseControlRequest, "resume"],
	]) {
		const human = await run(name, reply, "human");
		assert.equal(human.sent.length, 1, name);
		assert.equal(human.sent[0].target, "controller");
		assert.ok(human.sent[0].message instanceof Request, name);
		if (action) assert.equal(human.sent[0].message.action, action);
		assert.equal(human.printed.length, 1, name);
		assert.deepEqual(JSON.parse(human.printed[0]), reply);
		const json = await run(name, reply, "json");
		assert.deepEqual(json.printed.map(line => JSON.parse(line)), [reply], name);
	}
});
