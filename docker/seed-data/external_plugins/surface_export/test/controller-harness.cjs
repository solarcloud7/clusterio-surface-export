"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Address, atomicOverwriteFile } = require("@clusterio/lib");
const { ControllerPlugin } = require("../dist/node/controller.js");
const { enqueueWrite, setOutputFileWriterForTest } = require("../dist/node/lib/storage/persist-queue.js");
const messages = require("../dist/node/messages.js");

const server = id => new Address(Address.instance, id);

// The work of a controller can go on after its test. A late write would create the folder again.
const inUse = new Set();
const writeWhileInUse = async (target, data) => { if (inUse.has(path.dirname(target))) await atomicOverwriteFile(target, data); };

async function database(t) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-controller-"));
	inUse.add(dir);
	t.after(async () => {
		inUse.delete(dir);
		setOutputFileWriterForTest(writeWhileInUse);
		// Writes that have begun. A test can hold one for good.
		await Promise.race([Promise.all((await fs.readdir(dir)).map(name => enqueueWrite(path.join(dir, name), async () => {}))),
			new Promise(resolve => setTimeout(resolve, 500).unref())]);
		await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
	});
	const file = name => path.join(dir, name);
	return {
		dir, file,
		write: (name, value) => fs.writeFile(file(name), typeof value === "string" ? value : JSON.stringify(value)),
		text: name => fs.readFile(file(name), "utf8"),
		json: async name => JSON.parse(await fs.readFile(file(name), "utf8")),
		// Every write queued so far has ended, also those that nobody waits for.
		written: name => enqueueWrite(file(name), async () => {}),
		// Fails or holds the writes of one file. Every other file is written as usual, or by `others`.
		onWrite: (name, writer, others = writeWhileInUse) => setOutputFileWriterForTest((target, data) =>
			(target === file(name) ? writer : others)(target, data)),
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

function shipExport(jobId, platformIndex, lineage) {
	return new messages.PlatformExportEvent({ exportId: jobId, platformName: `ship ${platformIndex}`, platformIndex, instanceId: 1, timestamp: Date.now(),
		exportData: { platform_name: `ship ${platformIndex}`, platform: { name: `ship ${platformIndex}`, force: "player" }, entities: [], lineage, generation: 0 } });
}

/**
 * Two servers with one ship under way from 1 to 2. `hold` is the copy that waits on server 2, `result` what it has kept about the import.
 * `locations` are the places server 2 knows. Without them it is a server that cannot answer that question.
 * `refusal` is why server 1 does not let the ship leave, `warnings` what server 2 could not put back at the release.
 */
function servers() {
	const world = { sent: [], hold: null, result: null, sourceState: "pre_commit", locations: null, refusal: null, warnings: null };
	world.count = name => world.sent.filter(entry => entry.name === name).length;
	world.answer = async (instanceId, message) => {
		const name = message.constructor.name;
		world.sent.push({ instanceId, name, action: message.action, operationId: message.operationId });
		if (message instanceof messages.InstanceListPlatformsRequest) {
			return { autoPause: false, tickPaused: false, platforms: [{ platformIndex: 3, platformName: "ship 3", platformUid: "boot:3", forceName: "player",
				transferRefusal: world.refusal }] };
		}
		if (message.constructor.name === "SpaceLocationsRequest") {
			if (!world.locations) throw new Error("Unrecognized request surface_export:SpaceLocationsRequest");
			return { locations: world.locations };
		}
		if (message instanceof messages.LineagePresenceRequest) return { success: true, lineages: message.lineages.map(lineage => ({ lineage, present: false })) };
		if (message instanceof messages.ImportPlatformRequest) {
			if (message.exportData._transferId) world.hold = { transferId: message.exportData._transferId, lineage: message.exportData._lineage, generation: 1 };
			return { success: true, jobId: "import", epoch: "boot" };
		}
		if (message instanceof messages.DestinationTransferGateRequest) {
			if (world.hold?.transferId !== message.transferId) return { success: false, error: "No verified destination hold" };
			return message.action === "go_live" ? { success: true, ...(world.warnings ? { warnings: world.warnings } : {}) } : { success: true, ...world.hold };
		}
		if (message instanceof messages.GetSourceTransferLockStateRequest) return { state: world.sourceState, transferId: message.transferId };
		if (message instanceof messages.DeleteSourcePlatformRequest) return { success: true, passengers: [] };
		if (message instanceof messages.UnlockSourcePlatformRequest) { world.sourceState = "unlocked"; return { success: true }; }
		if (message instanceof messages.JobsStatusRequest) {
			return { version: 1, epoch: "boot", observedTick: 1, jobs: message.jobs.map(job => ({ ...job,
				...(instanceId === 2 && world.result ? { state: world.result.success ? "completed" : "failed", completion: world.result } : { state: "unavailable" }) })) };
		}
		if (message instanceof messages.ExportPlatformRequest) {
			await world.controller.request(shipExport("job", message.platformIndex, "lineage:boot:3"), server(1));
			return { success: true, exportId: "job" };
		}
		return { success: true };
	};
	return world;
}

async function transferCluster(t) {
	const db = await database(t), world = servers();
	await db.write("surface_export_gateways.json", { version: 2, links: [[1, 2]] });
	await db.write("surface_export_lineage_registry.json", { version: 1, entries: [] });
	const start = async () => world.controller = await startController(t, db.dir, world.answer);
	return { db, world, start };
}

/** Sends the ship as the game does it: the ship is already locked and exported when the controller is asked. */
async function sendFromGame(controller, jobId = "job", platformIndex = 3) {
	await controller.request(shipExport(jobId, platformIndex, `lineage:boot:${platformIndex}`), server(1));
	return controller.request(new messages.TransferPlatformRequest({ exportId: `1:${jobId}`, targetInstanceId: 2,
		sourceInstanceId: 1, sourceExportId: jobId }), server(1));
}

const pageRequest = platformIndex => new messages.StartPlatformTransferRequest({ sourceInstanceId: 1, sourcePlatformIndex: platformIndex,
	sourcePlatformUid: `boot:${platformIndex}`, targetInstanceId: 2, forceName: "player" });

/** Sends ship 3 from the page and waits until the destination has it. */
async function sendFromPage(controller, transferId) {
	assert.equal((await controller.request(pageRequest(3))).success, true);
	for (let i = 0; i < 200 && controller.plugin.activeTransfers.get(transferId)?.status !== "awaiting_validation"; i++) {
		await controller.plugin.orchestrator.requestQueue.pump();
		await new Promise(resolve => setTimeout(resolve, 5));
	}
}

/** What server 2 reports after it has checked ship 3. */
const verdict = success => new messages.TransferValidationEvent({ transferId: "1:job", platformName: "ship 3", sourceInstanceId: 1, success,
	validation: success ? { itemCountMatch: true, fluidCountMatch: true } : { itemCountMatch: false, mismatchDetails: "3 iron plates are missing" } });

module.exports = { database, messages, pageRequest, sendFromGame, sendFromPage, server, startController, transferCluster, verdict };
