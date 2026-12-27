"use strict";
// Somebody who types /plugin-import-file is told how it ended: by the game once it has the import, else by the instance.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { InstancePlugin } = require("../dist/node/instance.js");
const { LuaInterface } = require("../dist/node/lib/game/lua-interface.js");
const { UploadUncertain } = require("../dist/node/lib/game/upload-session.js");

const ship = { platform_name: "Hauler", compressed: true, payload: "eJw=" };

async function run(t, { content = JSON.stringify(ship), request = {}, upload } = {}) {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), "se-import-file-"));
	t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
	fs.mkdirSync(path.join(folder, "script-output", "folder"), { recursive: true });
	if (content !== null) fs.writeFileSync(path.join(folder, "script-output", "ship.json"), content);
	const plugin = Object.create(InstancePlugin.prototype);
	const said = [], sent = [], errors = [];
	plugin.instance = { path: (...parts) => path.join(folder, ...parts) };
	plugin.logger = { info: () => {}, verbose: () => {}, warn: () => {}, error: message => errors.push(message) };
	plugin.lua = {
		importPlatformChunked: async (name, force, data) => {
			sent.push({ name, force, data });
			if (upload) throw upload;
			return { version: 1, success: true, state: "accepted", jobId: "import_1", epoch: "e", attemptId: "e:1" };
		},
		printToPlayer: async (player, message) => { said.push([player, message]); },
	};
	await plugin.handleImportFileRequest({ filename: "ship.json", force_name: "player", requested_by: 4, ...request });
	return { said, sent, errors };
}

test("the game learns who asked for the import and then tells them itself", async t => {
	const { said, sent, errors } = await run(t);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].name, "Hauler");
	assert.equal(sent[0].data._requestedBy, 4);
	assert.deepEqual([said, errors], [[], []], "a second answer beside the one from the game");
});

test("only the player who typed the command is named, not one that the file names", async t => {
	const { sent } = await run(t, { content: JSON.stringify({ ...ship, _requestedBy: 9 }), request: { requested_by: undefined } });
	assert.equal("_requestedBy" in sent[0].data, false);
});

test("the player is told why a file could not be imported, and the log gives the cause", async t => {
	for (const [options, answer, cause] of [
		[{ content: null }, "There is no file 'ship.json' in the script-output folder of this server.", /ENOENT/],
		[{ request: { filename: "folder" } }, "The file 'folder' could not be read. The server log gives the reason.", /EISDIR/],
		[{ content: "{\"platform_name\": " }, "The file 'ship.json' is not an exported platform.", /JSON/],
		[{ content: "null" }, "The file 'ship.json' is not an exported platform.", /no JSON object/],
		[{ content: "[]" }, "The file 'ship.json' is not an exported platform.", /no JSON object/],
		[{ upload: new Error("Upload runtime is not ready") }, "Upload runtime is not ready", /not ready/],
	]) {
		const { said, sent, errors } = await run(t, options);
		const filename = options.request?.filename ?? "ship.json";
		assert.deepEqual(said, [[4, `The import of '${filename}' failed: ${answer}`]]);
		assert.equal(sent.length, options.upload ? 1 : 0);
		assert.equal(errors.length, 1, errors.join("\n"));
		assert.match(errors[0], cause);
	}
});

test("an import that may have started is not called failed", async t => {
	const { said } = await run(t, { upload: new UploadUncertain("Import admission is unconfirmed", "e:1", "e") });
	assert.equal(said.length, 1);
	assert.match(said[0][1], /^It is unknown whether the import of 'ship\.json' started\./);
	assert.doesNotMatch(said[0][1], /failed/);
});

test("the server console is answered by the log alone", async t => {
	const { said, errors } = await run(t, { content: null, request: { requested_by: undefined } });
	assert.deepEqual(said, []);
	assert.equal(errors.length, 1);
});

test("the answer goes to that player only, on one line and without breaking out of its text", async () => {
	const commands = [];
	const lua = new LuaInterface({ sendRcon: async command => { commands.push(command); return ""; } }, {});
	await lua.printToPlayer(4, "no \"ship\"\nhere");
	assert.deepEqual(commands, ["/sc local player = game.get_player(4) if player then player.print(\"no \\\"ship\\\"\\nhere\") end"]);
});
