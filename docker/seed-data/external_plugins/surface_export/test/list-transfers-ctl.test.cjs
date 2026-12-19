"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { controlWith, registeredCommands } = require("./ctl-harness.cjs");

const distNode = path.join(__dirname, "..", "dist", "node");
const messages = require(path.join(distNode, "messages.js"));
const registered = registeredCommands();

const command = registered.find(c => String(c.definition[0]).startsWith("list-transfers"));

async function invoke(args, summaries = [], format = "human") {
	const sent = [];
	const printed = [];
	const originalLog = console.log;
	console.log = (line) => printed.push(line);
	const control = controlWith(async (target, message) => { sent.push({ target, message }); return summaries; }, format);
	try {
		await command.handler(args, control);
		control.output.finish();
	} finally {
		console.log = originalLog;
	}
	return { sent, printed };
}

test("it sends ListTransactionLogsRequest with the parsed limit", async () => {
	const { sent } = await invoke({ limit: 200 });
	assert.equal(sent.length, 1);
	assert.equal(sent[0].target, "controller");
	assert.ok(sent[0].message instanceof messages.ListTransactionLogsRequest,
		"must reuse the existing message, not invent a parallel one");
	assert.equal(sent[0].message.limit, 200);
});

test("it defaults to 50 when no limit is given", async () => {
	const { sent } = await invoke({});
	assert.equal(sent[0].message.limit, 50);
});

test("the result goes through the ctl output, so no success line follows it in either format", async () => {
	const summaries = [{ transferId: "2:001_alpha", status: "completed", registrySource: "active" }];
	for (const format of ["human", "json"]) {
		const { printed } = await invoke({ limit: 10 }, summaries, format);
		assert.deepEqual(printed.map(line => JSON.parse(line)), [summaries], format);
	}
	const empty = await invoke({ limit: 10 }, [], "human");
	assert.deepEqual(empty.printed, ["[]"]);
});

test("an out-of-range or non-integer limit THROWS instead of silently becoming 50", async () => {
	for (const bad of [0, -1, 501, 1.5, "abc", NaN]) {
		await assert.rejects(() => invoke({ limit: bad }), /limit must be an integer between 1 and 500/,
			`limit=${JSON.stringify(bad)} must be refused loudly`);
	}
	for (const good of [1, 500, "250"]) {
		const { sent } = await invoke({ limit: good });
		assert.equal(sent[0].message.limit, Number(good));
	}
});
