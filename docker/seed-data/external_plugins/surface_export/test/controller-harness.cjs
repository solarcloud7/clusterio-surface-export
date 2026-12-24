"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Address, atomicOverwriteFile } = require("@clusterio/lib");
const { ControllerPlugin } = require("../dist/node/controller.js");
const { enqueueWrite, setOutputFileWriterForTest } = require("../dist/node/lib/persist-queue.js");
const messages = require("../dist/node/messages.js");

async function database(t) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-controller-"));
	t.after(async () => {
		setOutputFileWriterForTest(null);
		await fs.rm(dir, { recursive: true, force: true });
	});
	const file = name => path.join(dir, name);
	return {
		dir, file,
		write: (name, value) => fs.writeFile(file(name), typeof value === "string" ? value : JSON.stringify(value)),
		text: name => fs.readFile(file(name), "utf8"),
		json: async name => JSON.parse(await fs.readFile(file(name), "utf8")),
		// Every write queued so far has ended, also those that nobody waits for.
		written: name => enqueueWrite(file(name), async () => {}),
		// Fails or holds the writes of one file. Every other file is written as usual.
		onWrite: (name, writer) => setOutputFileWriterForTest((target, data) =>
			target === file(name) ? writer(target, data) : atomicOverwriteFile(target, data)),
	};
}

/** Starts the real controller plugin over the files in the directory. `answer` stands for the game servers. */
async function startController(t, dir, answer = () => { throw new Error("No server was expected to be asked"); }, config = {}) {
	const handlers = new Map(), log = [];
	const controller = {
		config: { get: key => key === "controller.database_directory" ? dir : config[key] },
		instances: new Map([1, 2].map(id => [id, { id, status: "running", config: {
			get: key => ({ "instance.assigned_host": 1, "instance.name": `server ${id}` })[key],
		} }])),
		hosts: new Map([[1, { id: 1, name: "host", connected: true }]]),
		wsServer: { controlConnections: new Map() },
		handle: (Message, handler) => handlers.set(Message, handler),
		sendTo: async ({ instanceId }, message) => answer(instanceId, message),
	};
	const logger = Object.fromEntries(["info", "verbose", "warn", "error", "audit"].map(level =>
		[level, message => log.push({ level, message })]));
	const plugin = new ControllerPlugin(controller, logger);
	await plugin.init();
	plugin.resolver = plugin.createResolver({ snapshotWaitMs: 150, pollMs: 5 });
	const stop = () => {
		for (const timer of plugin.txLogger.timingWrites.values()) clearTimeout(timer);
		plugin.txLogger.timingWrites.clear();
		return plugin.onShutdown();
	};
	t.after(stop);
	return {
		plugin, log, stop,
		// The same way as a user, clusterioctl or a server: through the registered handler.
		request: async (message, src = new Address(Address.control, 1)) => handlers.get(message.constructor)(message, src),
		deliver: event => plugin.receivePlatformExport(event, new Address(Address.instance, event.instanceId)),
	};
}

module.exports = { database, messages, startController };
