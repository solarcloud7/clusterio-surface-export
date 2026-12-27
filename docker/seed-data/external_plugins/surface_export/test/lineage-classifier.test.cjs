"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { classifyPlatform, mintedLineage, needsVerdict } = require("../dist/node/lib/lineage/lineage-classifier");
const { LineageRegistry } = require("../dist/node/lib/lineage/lineage-registry");
const { ControllerPlugin } = require("../dist/node/controller");
const messages = require("../dist/node/messages");

const I = 1, J = 2, EPOCH = "boot-now", L = "lineage:boot-old:15";
const context = (overrides = {}) => ({ instanceId: I, epoch: EPOCH, mode: "plugin_history", allowAdoption: false, ...overrides });
const facts = (overrides = {}) => ({ platformIndex: 3, platformUid: "boot-old:15", hadIdentity: true, lineage: L, generation: 0,
	hubUnitNumber: 15, surfaceIndex: 8, platformName: "ship", forceName: "player", lockKind: "startup", jobOwns: false,
	journalUidMatch: false, journalHubMatch: false, protected: false, ...overrides });
const hints = (overrides = {}) => ({ inTransit: false, historyMatch: false, duplicateLocal: false, ...overrides });
const entry = (overrides = {}) => ({ instanceId: I, generation: 0, platformName: "ship", forceName: "player", lastExportId: null,
	updatedAt: 1, source: "claim", ...overrides });
const verdictOf = (...args) => classifyPlatform(...args).verdict;

test("platforms that keep an existing lock or hold get no classification", () => {
	for (const lockKind of [null, "transfer", "export", "quarantine"]) {
		assert.equal(needsVerdict(facts({ lockKind })), false, String(lockKind));
		assert.equal(verdictOf(facts({ lockKind }), hints(), undefined, undefined, context()), "unchanged");
	}
	assert.equal(needsVerdict(facts({ lockKind: "transfer", journalUidMatch: true })), true, "a retired copy still gets a verdict");
});

test("a platform without lineage is minted silently unless a hint says it may be a retired copy", () => {
	const legacy = facts({ lineage: null, generation: null, hadIdentity: false });
	const minted = classifyPlatform(legacy, hints(), undefined, undefined, context());
	assert.deepEqual([minted.verdict, minted.lineage, minted.generation, minted.mint, minted.claim],
		["normal", mintedLineage(EPOCH, 15), 0, true, true]);
	assert.equal(verdictOf(facts({ lineage: null, generation: null }), hints(), undefined, undefined, context()), "normal");
	assert.equal(verdictOf({ ...legacy, journalHubMatch: true }, hints(), undefined, undefined, context()), "legacy_unclassified",
		"a legacy platform whose hub matches a retired record was released");
	assert.equal(verdictOf(facts({ lineage: null, generation: null, journalHubMatch: true }), hints(), undefined, undefined, context()), "normal",
		"an identified platform was quarantined by a coincidental hub number");
	assert.equal(verdictOf(facts({ lineage: null, generation: null }), hints({ historyMatch: true }), undefined, undefined, context()), "legacy_unclassified");
	assert.equal(verdictOf(facts({ lineage: null, generation: null, journalUidMatch: true }), hints(), undefined, undefined, context()), "legacy_unclassified");
	assert.equal(verdictOf(facts({ lineage: null, generation: null, protected: true }), hints(), undefined, undefined, context()), "unresolved_handoff");
	const owned = classifyPlatform(facts({ lineage: null, generation: null, jobOwns: true }), hints(), undefined, undefined, context());
	assert.equal(owned.verdict, "normal");
	assert.equal(owned.mint, undefined, "a platform owned by a Lua job was given a lineage");
	assert.equal(verdictOf(facts({ platformUid: null, hubUnitNumber: null, lineage: null, generation: null }), hints(), undefined, undefined, context()), "no_identity");
});

test("the registry decides a lineage-bearing copy", () => {
	const claim = classifyPlatform(facts(), hints(), undefined, undefined, context());
	assert.equal(claim.verdict, "normal");
	assert.equal(claim.claim, true);
	assert.equal(verdictOf(facts({ generation: 1 }), hints(), undefined, undefined, context()), "unregistered");
	assert.equal(verdictOf(facts({ generation: 2 }), hints(), entry({ generation: 2 }), undefined, context()), "normal");
	assert.equal(classifyPlatform(facts({ generation: 2 }), hints(), entry({ generation: 2 }), undefined, context()).claim, undefined);
	assert.equal(verdictOf(facts({ generation: 1 }), hints(), entry({ generation: 2 }), undefined, context()), "stale_self");
	assert.equal(verdictOf(facts({ generation: 3 }), hints(), entry({ generation: 2 }), undefined, context()), "ahead_of_registry");
	assert.equal(verdictOf(facts({ generation: 3 }), hints(), entry({ instanceId: J, generation: 2 }), undefined, context()), "ahead_of_registry");
	assert.equal(verdictOf(facts(), hints({ duplicateLocal: true }), undefined, undefined, context()), "duplicate_local");
	assert.equal(verdictOf(facts(), hints({ inTransit: true }), entry(), undefined, context()), "in_transit",
		"a copy with an unresolved transfer intent was released");
	assert.equal(verdictOf(facts({ protected: true }), hints(), entry(), undefined, context()), "unresolved_handoff");
	assert.equal(classifyPlatform(facts({ journalUidMatch: true }), hints(), undefined, undefined, context()).claim, undefined,
		"a retired copy was claimed");
});

test("another holder decides by presence; uncertainty is never absence", () => {
	const other = entry({ instanceId: J, generation: 1 });
	const pending = classifyPlatform(facts(), hints(), other, undefined, context());
	assert.deepEqual([pending.verdict, pending.presenceNeeded, pending.holderInstanceId, pending.holderGeneration], ["unverified", J, J, 1]);
	assert.equal(verdictOf(facts(), hints(), other, { state: "unknown", reason: "offline" }, context({ mode: "save_game", allowAdoption: true })), "unverified");
	assert.equal(verdictOf(facts(), hints(), other, { state: "present" }, context({ mode: "save_game", allowAdoption: true })), "duplicate");
	const kept = classifyPlatform(facts(), hints(), other, { state: "absent" }, context());
	assert.deepEqual([kept.verdict, kept.adopt], ["rollback_other", undefined], "plugin_history adopted a rolled-back copy");
	const withheld = classifyPlatform(facts(), hints(), other, { state: "absent" }, context({ mode: "save_game", allowAdoption: false }));
	assert.equal(withheld.adopt, undefined, "unresolved ownership allowed adoption");
	const adopted = classifyPlatform(facts(), hints(), other, { state: "absent" }, context({ mode: "save_game", allowAdoption: true }));
	assert.deepEqual([adopted.verdict, adopted.adopt, adopted.adoptGeneration], ["rollback_other", true, 2]);
	assert.equal(verdictOf(facts(), hints({ inTransit: true }), other, { state: "absent" }, context({ mode: "save_game", allowAdoption: true })), "in_transit");
});

function controllerHarness(overrides = {}) {
	const plugin = Object.create(ControllerPlugin.prototype);
	const sends = [];
	const presence = new Map();
	Object.assign(plugin, {
		logger: { info() {}, warn() {}, error() {}, verbose() {} },
		recoveryReservations: new Map([[I, { epoch: EPOCH, mode: "plugin_history", allowAdoption: false, protectedSourceIndexes: [] }]]),
		lineageRegistry: new LineageRegistry(),
		pendingTransfers: new Map(), activeTransfers: new Map(), persistedTransactionLogs: [], auditIndex: new Map(),
		isInstanceOnline: id => id !== 99,
		controller: { sendTo: async (target, message) => {
			sends.push({ target, message });
			const reply = presence.get(target.instanceId);
			if (reply instanceof Error) throw reply;
			return typeof reply === "function" ? reply(message) : reply;
		} },
		...overrides,
	});
	return { plugin, sends, presence };
}

const classify = (plugin, platforms, epoch = EPOCH) =>
	plugin.handleLineageClassifyRequest(new messages.LineageClassifyRequest({ instanceId: I, epoch, platforms }), { id: I });

test("classification needs the caller's own recovery reservation", async () => {
	const { plugin } = controllerHarness();
	await assert.rejects(plugin.handleLineageClassifyRequest(new messages.LineageClassifyRequest({ instanceId: I, epoch: EPOCH, platforms: [] }), { id: J }), /identity mismatch/);
	await assert.rejects(classify(plugin, [], "old-boot"), /session changed/);
	plugin.lineageRegistry.loadError = "registry unreadable";
	await assert.rejects(classify(plugin, []), /registry unreadable/);
});

test("claims persist only for normal verdicts and a lost presence reply quarantines", async () => {
	const { plugin, presence, sends } = controllerHarness();
	await plugin.lineageRegistry.update(draft => {
		draft.set("lineage:boot-old:16", { instanceId: J, generation: 1, platformName: "b", forceName: "player", lastExportId: "2:x", updatedAt: 1, source: "transfer" });
		draft.set("lineage:boot-old:17", { instanceId: 99, generation: 1, platformName: "c", forceName: "player", lastExportId: "2:y", updatedAt: 1, source: "transfer" });
	});
	presence.set(J, new Error("Session Closed"));
	const { verdicts } = await classify(plugin, [
		facts({ platformIndex: 3 }),
		facts({ platformIndex: 4, lineage: "lineage:boot-old:16", hubUnitNumber: 16 }),
		facts({ platformIndex: 5, lineage: "lineage:boot-old:17", hubUnitNumber: 17 }),
		facts({ platformIndex: 6, lineage: null, generation: null, hadIdentity: false, hubUnitNumber: 18, platformUid: "boot-old:18" }),
	]);
	assert.deepEqual(verdicts.map(verdict => verdict.verdict), ["normal", "unverified", "unverified", "normal"]);
	assert.match(verdicts[1].hints.presence, /Session Closed/);
	assert.match(verdicts[2].hints.presence, /offline or reconciling/);
	assert.equal(sends.length, 1, "an offline holder was asked anyway");
	assert.equal(plugin.lineageRegistry.get(L).instanceId, I);
	assert.equal(plugin.lineageRegistry.get(mintedLineage(EPOCH, 18)).generation, 0);
	assert.equal(plugin.lineageRegistry.get("lineage:boot-old:16").instanceId, J, "an unverified copy changed the registry");
});

test("a definite answer from the holder decides duplicate or rollback, and save_game adoption commits a higher generation", async () => {
	for (const [present, mode, allowAdoption, expected, holder, generation] of [
		[true, "save_game", true, "duplicate", J, 1],
		[false, "plugin_history", false, "rollback_other", J, 1],
		[false, "save_game", true, "rollback_other", I, 2],
	]) {
		const { plugin, presence } = controllerHarness();
		plugin.recoveryReservations.set(I, { epoch: EPOCH, mode, allowAdoption, protectedSourceIndexes: [] });
		await plugin.lineageRegistry.update(draft => draft.set(L, { instanceId: J, generation: 1, platformName: "ship", forceName: "player",
			lastExportId: "1:x", updatedAt: 1, source: "transfer" }));
		presence.set(J, message => ({ success: true, lineages: message.lineages.map(lineage => ({ lineage, present })) }));
		const [verdict] = (await classify(plugin, [facts()])).verdicts;
		assert.equal(verdict.verdict, expected);
		const saved = plugin.lineageRegistry.get(L);
		assert.deepEqual([saved.instanceId, saved.generation], [holder, generation]);
		if (expected === "rollback_other" && allowAdoption) assert.deepEqual([verdict.adopt, verdict.adoptGeneration, saved.source], [true, 2, "resolution"]);
	}
});

/** A save_game server 1 that takes a restored ship over, whose current copy server 2 no longer has. The registry is a real file. */
async function takenOver(t) {
	const fs = require("node:fs/promises");
	const path = require("node:path");
	const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "se-takeover-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, "registry.json");
	const session = { epoch: EPOCH, mode: "save_game", allowAdoption: true, protectedSourceIndexes: [] };
	const start = async () => {
		const { plugin, presence, sends } = controllerHarness();
		plugin.recoveryReservations.set(I, { ...session });
		await plugin.lineageRegistry.load(file);
		assert.equal(plugin.lineageRegistry.loadError, null);
		presence.set(J, message => ({ success: true, lineages: message.lineages.map(lineage => ({ lineage, present: false })) }));
		return { plugin, presence, sends, saved: () => fs.readFile(file, "utf8") };
	};
	const controller = await start();
	await controller.plugin.lineageRegistry.update(draft => draft.set(L, entry({ instanceId: J, generation: 1, lastExportId: "1:x", source: "transfer" })));
	const [answer] = (await classify(controller.plugin, [facts()])).verdicts;
	assert.deepEqual([answer.verdict, answer.adopt, answer.adoptGeneration, answer.holderInstanceId, answer.holderGeneration], ["rollback_other", true, 2, J, 1]);
	return { ...controller, answer, session, start };
}

test("the same question of the same server start gets the same answer, also after a restart of the controller", async t => {
	const { plugin, answer, saved, start } = await takenOver(t);
	const file = await saved();
	assert.deepEqual((await classify(plugin, [facts()])).verdicts, [answer], "the only copy of the ship would stay locked");
	const restarted = await start();
	for (let i = 0; i < 3; i++) assert.deepEqual((await classify(restarted.plugin, [facts()])).verdicts, [answer]);
	assert.equal(await restarted.saved(), file, "a repeated question changed the list of ship histories");
	const [released] = (await classify(restarted.plugin, [facts({ generation: 2 })])).verdicts;
	assert.deepEqual([released.verdict, released.adopt], ["normal", undefined], "the ship that already has its new number is not the old one again");
});

test("a repeated question of another server start, of another ship or without the permission to take over stays refused", async t => {
	const { plugin, session } = await takenOver(t);
	const ask = async (platforms = [facts()], overrides = {}) => {
		plugin.recoveryReservations.set(I, { ...session, ...overrides });
		return (await classify(plugin, platforms, overrides.epoch ?? EPOCH)).verdicts.map(verdict => [verdict.verdict, verdict.adopt]);
	};
	const refused = [["stale_self", undefined]];
	assert.deepEqual(await ask([facts()], { epoch: "boot-later" }), refused, "a later start of the server got the old save a second time");
	assert.deepEqual(await ask([facts({ platformUid: "boot-old:99" })]), refused, "another ship with the same history was released");
	assert.deepEqual(await ask([facts()], { mode: "plugin_history" }), refused);
	assert.deepEqual(await ask([facts()], { allowAdoption: false }), refused);
	assert.deepEqual(await ask([facts(), facts({ platformIndex: 4 })]), [["duplicate_local", undefined], ["duplicate_local", undefined]]);
	plugin.pendingTransfers.set("1:job", { transferId: "1:job", sourceInstanceId: I, targetInstanceId: J, sourcePlatformIndex: 3, lineage: L, lineageGeneration: 2 });
	assert.deepEqual(await ask(), [["in_transit", undefined]]);
	plugin.pendingTransfers.clear();
	assert.deepEqual(await ask(), [["rollback_other", true]], "none of the refused questions may use up the answer");
});

test("a repeated question never brings back a ship that moved on or that an administrator decided about", async t => {
	for (const [what, present, move, expected] of [
		["a transfer to server 2", true, registry => registry.commitTransfer({ lineage: L, transferId: "1:next", sourceInstanceId: I, targetInstanceId: J,
			fromGeneration: 2, toGeneration: 3, platformName: "ship", forceName: "player" }), "duplicate"],
		["a transfer to server 2 that server 2 cannot confirm", null, registry => registry.commitTransfer({ lineage: L, transferId: "1:next", sourceInstanceId: I,
			targetInstanceId: J, fromGeneration: 2, toGeneration: 3, platformName: "ship", forceName: "player" }), "unverified"],
		["a decision for another copy on this server", false, registry => registry.update(draft => draft.set(L, entry({ generation: 3,
			lastExportId: "resolution:req-1", source: "resolution" }))), "stale_self"],
	]) {
		const { plugin, presence } = await takenOver(t);
		await move(plugin.lineageRegistry);
		presence.set(J, message => present === null ? { success: false } : { success: true, lineages: message.lineages.map(lineage => ({ lineage, present })) });
		const before = plugin.lineageRegistry.get(L);
		const [verdict] = (await classify(plugin, [facts()])).verdicts;
		assert.deepEqual([verdict.verdict, verdict.adopt], [expected, undefined], what);
		assert.deepEqual(plugin.lineageRegistry.get(L), before, what);
	}
});

test("a damaged note about a taken over ship makes the list of ship histories unreadable", async t => {
	const { plugin, saved } = await takenOver(t);
	const fs = require("node:fs/promises");
	const good = JSON.parse(await saved()), file = plugin.lineageRegistry.file;
	for (const adoption of [null, {}, { ...good.entries[0][1].adoption, epoch: "" }, { ...good.entries[0][1].adoption, generation: -1 }]) {
		good.entries[0][1].adoption = adoption;
		await fs.writeFile(file, JSON.stringify(good));
		const registry = new LineageRegistry();
		await registry.load(file);
		assert.match(registry.loadError ?? "", /unreadable/, JSON.stringify(adoption));
	}
});

test("a copy that an in-progress resolution targets is never adopted at startup", async () => {
	for (const [field, extra] of [["resolved", {}], ["deleted", { instanceId: J, platformIndex: 9, deleteInstanceId: I, deletePlatformIndex: 3 }]]) {
		const { plugin, presence } = controllerHarness();
		plugin.recoveryReservations.set(I, { epoch: EPOCH, mode: "save_game", allowAdoption: true, protectedSourceIndexes: [] });
		await plugin.lineageRegistry.update((draft, resolutions) => {
			draft.set(L, { instanceId: J, generation: 1, platformName: "ship", forceName: "player", lastExportId: "1:x", updatedAt: 1, source: "transfer" });
			resolutions.set("req-00000001", { requestId: "req-00000001", signature: "[]", action: "stale_copy", instanceId: I, platformIndex: 3,
				platformUid: "boot-old:15", step: "delete", status: "in_progress", lineage: "lineage:other:1", ...extra });
		});
		presence.set(J, message => ({ success: true, lineages: message.lineages.map(lineage => ({ lineage, present: false })) }));
		const [verdict] = (await classify(plugin, [facts()])).verdicts;
		assert.equal(verdict.verdict, "in_transit", `${field}: startup classified a copy under resolution as ${verdict.verdict}`);
		assert.equal(verdict.adopt, undefined);
		assert.deepEqual([plugin.lineageRegistry.get(L).instanceId, plugin.lineageRegistry.get(L).generation], [J, 1]);
		const [other] = (await classify(plugin, [facts({ platformIndex: 4 })])).verdicts;
		assert.equal(other.verdict, "rollback_other", `${field}: a copy no resolution targets was held in transit`);
	}
});

test("a malformed or partial presence reply is uncertainty", async () => {
	for (const reply of [undefined, { success: false }, { success: true }, { success: true, lineages: [{ lineage: L }] },
		{ success: true, lineages: [{ lineage: "lineage:other:1", present: false }] }]) {
		const { plugin, presence } = controllerHarness();
		plugin.recoveryReservations.set(I, { epoch: EPOCH, mode: "save_game", allowAdoption: true, protectedSourceIndexes: [] });
		await plugin.lineageRegistry.update(draft => draft.set(L, { instanceId: J, generation: 1, platformName: "ship", forceName: "player",
			lastExportId: "1:x", updatedAt: 1, source: "transfer" }));
		presence.set(J, reply);
		const [verdict] = (await classify(plugin, [facts()])).verdicts;
		assert.equal(verdict.verdict, "unverified", JSON.stringify(reply));
		assert.equal(plugin.lineageRegistry.get(L).instanceId, J);
	}
});

test("a superseded boot cannot claim a platform while another registry write is in flight", async t => {
	const fs = require("node:fs/promises");
	const path = require("node:path");
	const { enqueueWrite } = require("../dist/node/lib/storage/persist-queue");
	const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "se-claims-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, "registry.json");
	const { plugin } = controllerHarness();
	await plugin.lineageRegistry.load(file);
	const write = Promise.withResolvers();
	const held = enqueueWrite(file, () => write.promise);
	const prior = plugin.lineageRegistry.update(draft => draft.set("lineage:boot-old:16", entry()));
	const stale = classify(plugin, [facts()]);
	await new Promise(resolve => setImmediate(resolve));
	plugin.recoveryReservations.set(I, { epoch: "new-boot" });
	write.resolve();
	await Promise.all([held, prior, assert.rejects(stale, /session changed/)]);
	assert.equal(plugin.lineageRegistry.get(L), undefined);
});

test("two instances loading the same generation-zero copy: exactly one claims it", async () => {
	const registry = new LineageRegistry();
	const first = controllerHarness({ lineageRegistry: registry });
	const second = controllerHarness({ lineageRegistry: registry });
	second.plugin.recoveryReservations = new Map([[J, { epoch: "boot-j", mode: "plugin_history", allowAdoption: false, protectedSourceIndexes: [] }]]);
	second.presence.set(I, { success: false, error: "Source recovery is not ready" });
	const [a, b] = await Promise.all([
		classify(first.plugin, [facts()]),
		second.plugin.handleLineageClassifyRequest(new messages.LineageClassifyRequest({ instanceId: J, epoch: "boot-j", platforms: [facts()] }), { id: J }),
	]);
	assert.deepEqual([a.verdicts[0].verdict, b.verdicts[0].verdict], ["normal", "unverified"]);
	assert.equal(registry.get(L).instanceId, I);
});

test("only history that implies a registry write makes a missing registry unreadable", () => {
	const { plugin } = controllerHarness();
	plugin.platformStorage = new Map([["1:gen0", { exportData: { lineage: L, generation: 0 } }]]);
	plugin.pendingTransfers.set("1:gen0", { transferId: "1:gen0", lineage: L, lineageGeneration: 0 });
	plugin.activeTransfers.set("1:gen0", { transferId: "1:gen0", lineage: L, lineageGeneration: 0, status: "awaiting_validation" });
	plugin.persistedTransactionLogs = [{ transferId: "1:failed", transferInfo: { operationType: "transfer", status: "failed", lineage: L } }];
	assert.equal(plugin.hasLineageHistory(), false, "a generation-0 export or transfer that never committed was treated as registry history");
	for (const arrange of [
		p => p.platformStorage.set("1:gen1", { exportData: { lineage: L, generation: 1 } }),
		p => p.pendingTransfers.set("2:gen1", { transferId: "2:gen1", lineage: L, lineageGeneration: 1 }),
		p => p.activeTransfers.set("1:done", { transferId: "1:done", operationType: "transfer", lineage: L, lineageGeneration: 0, status: "completed" }),
		p => p.persistedTransactionLogs.push({ transferId: "1:logged", transferInfo: { operationType: "transfer", status: "completed", lineage: L } }),
	]) {
		const { plugin: other } = controllerHarness();
		other.platformStorage = new Map();
		other.persistedTransactionLogs = [];
		arrange(other);
		assert.equal(other.hasLineageHistory(), true, String(arrange));
	}
});

test("an in-progress resolution holds its lineage in transit until it ends", async () => {
	const { plugin } = controllerHarness();
	assert.equal(plugin.lineage.lineageInTransit(L), false);
	const record = { requestId: "req-00000001", signature: "[]", action: "keep_this", instanceId: I, platformIndex: 3, platformUid: "boot-old:15",
		step: "delete", status: "in_progress", lineage: L };
	await plugin.lineageRegistry.update((_draft, resolutions) => { resolutions.set(record.requestId, record); });
	assert.equal(plugin.lineage.lineageInTransit(L), true, "a transfer or adoption could start while a resolution of the lineage is in progress");
	assert.equal(plugin.lineage.lineageInTransit("lineage:boot-old:16"), false);
	await plugin.lineageRegistry.update((_draft, resolutions) => { resolutions.set(record.requestId, { ...record, status: "failed", step: "failed" }); });
	assert.equal(plugin.lineage.lineageInTransit(L), false);
	for (const action of ["adopt", "new_platform", "release"]) {
		const id = `req-${action}-0001`;
		await plugin.lineageRegistry.update((_draft, resolutions) => { resolutions.set(id, { ...record, requestId: id, action, step: action === "new_platform" ? "minted" : "delete" }); });
		assert.equal(plugin.lineage.lineageInTransit(L), true, `${action} did not hold its lineage in transit`);
		await plugin.lineageRegistry.update((_draft, resolutions) => { resolutions.set(id, { ...record, requestId: id, action, status: "completed", step: "completed" }); });
	}
	await plugin.lineageRegistry.update((_draft, resolutions) => { resolutions.set("req-both-0001", { ...record, requestId: "req-both-0001", action: "new_platform", step: "admitted" }); });
	assert.equal(plugin.lineage.lineageInTransit(L), false,
		"keep both held the OTHER copy's lineage in transit before minting its own; a holder restart in that window would quarantine the live copy");
	await plugin.lineageRegistry.update((_draft, resolutions) => { resolutions.set("req-both-0001", { ...record, requestId: "req-both-0001", action: "new_platform", step: "minted", lineage: "lineage:boot-new:15" }); });
	assert.equal(plugin.lineage.lineageInTransit(L), false);
	assert.equal(plugin.lineage.lineageInTransit("lineage:boot-new:15"), true, "the minted lineage was not held in transit until the claim");
	await plugin.lineageRegistry.update((_draft, resolutions) => { resolutions.set("req-both-0001", { ...record, requestId: "req-both-0001", action: "new_platform", status: "completed", step: "completed", lineage: "lineage:boot-new:15" }); });
	for (const action of ["stale_copy", "keep_other"]) {
		const id = `req-${action}-0001`;
		await plugin.lineageRegistry.update((_draft, resolutions) => { resolutions.set(id, { ...record, requestId: id, action }); });
		assert.equal(plugin.lineage.lineageInTransit(L), false, `a delete-only ${action} quarantined other copies of its lineage`);
	}
});

test("pending intents and completed history are hints the controller owns", async () => {
	const { plugin } = controllerHarness();
	plugin.pendingTransfers.set("1:job", { transferId: "1:job", sourceInstanceId: I, targetInstanceId: J, sourcePlatformIndex: 3,
		sourcePlatformName: "ship", forceName: "player", startedAt: 1, exportId: "1:job", lineage: L, lineageGeneration: 0 });
	plugin.persistedTransactionLogs = [{ transferId: "1:done", transferInfo: { operationType: "transfer", status: "completed",
		sourceInstanceId: I, platformUid: "boot-old:20" } }];
	plugin.auditIndex.set("1:audit", { operationType: "transfer", status: "completed", sourceInstanceId: I, platformUid: "boot-old:21" });
	plugin.auditIndex.set("1:failed", { operationType: "transfer", status: "failed", sourceInstanceId: I, platformUid: "boot-old:22" });
	const { verdicts } = await classify(plugin, [
		facts(),
		facts({ platformIndex: 4, lineage: null, generation: null, platformUid: "boot-old:20", hubUnitNumber: 20 }),
		facts({ platformIndex: 5, lineage: null, generation: null, platformUid: "boot-old:21", hubUnitNumber: 21 }),
		facts({ platformIndex: 6, lineage: null, generation: null, platformUid: "boot-old:22", hubUnitNumber: 22 }),
	]);
	assert.deepEqual(verdicts.map(verdict => verdict.verdict), ["in_transit", "legacy_unclassified", "legacy_unclassified", "normal"]);
	assert.equal(plugin.lineageRegistry.get(L), undefined, "an in-transit copy was claimed");
	plugin.pendingTransfers.clear();
	plugin.activeTransfers.set("1:live", { transferId: "1:live", status: "awaiting_validation", lineage: L, sourceInstanceId: I, targetInstanceId: J });
	assert.equal((await classify(plugin, [facts()])).verdicts[0].verdict, "in_transit", "an active transfer without an intent released its copy");
});

test("an in-transit or unresolved handoff quarantine records the owning source job, and only that one", async () => {
	assert.equal(classifyPlatform(facts(), hints({ inTransit: true, ownerJobId: "job-1" }), entry(), undefined, context()).ownerJobId, "job-1");
	assert.equal(classifyPlatform(facts({ protected: true }), hints({ ownerJobId: "job-1" }), entry(), undefined, context()).ownerJobId, "job-1");
	assert.equal(classifyPlatform(facts({ lineage: null, generation: null, protected: true }), hints({ ownerJobId: "job-1" }), undefined, undefined, context()).ownerJobId, "job-1");
	assert.equal(classifyPlatform(facts(), hints({ ownerJobId: "job-1" }), entry({ instanceId: J, generation: 1 }), { state: "present" }, context()).ownerJobId,
		undefined, "a duplicate became releasable by a transfer");
	const { plugin } = controllerHarness();
	const intent = (id, overrides) => ({ transferId: `1:${id}`, sourceExportId: id, sourceInstanceId: I, targetInstanceId: J, sourcePlatformIndex: 3,
		sourcePlatformName: "ship", forceName: "player", startedAt: 1, exportId: `1:${id}`, lineage: L, lineageGeneration: 0, ...overrides });
	plugin.pendingTransfers.set("1:job-a", intent("job-a"));
	assert.equal(plugin.lineage.owningSourceJob(I, facts()), "job-a");
	assert.equal(plugin.lineage.owningSourceJob(J, facts()), null, "another instance's transfer owns this copy");
	assert.equal(plugin.lineage.owningSourceJob(I, facts({ lineage: "lineage:other:1" })), null);
	assert.equal(plugin.lineage.owningSourceJob(I, facts({ lineage: null, generation: null })), "job-a", "an unlineaged source lost its handoff owner");
	plugin.platformStorage = new Map([["1:job-a", { exportData: { platform_uid: "boot-old:99" } }]]);
	assert.equal(plugin.lineage.owningSourceJob(I, facts({ lineage: null, generation: null })), null, "a reused index gave another platform's handoff owner");
	plugin.platformStorage.set("1:job-a", { exportData: { platform_uid: facts().platformUid } });
	assert.equal(plugin.lineage.owningSourceJob(I, facts({ lineage: null, generation: null })), "job-a");
	plugin.platformStorage.clear();
	plugin.activeTransfers.set("1:other", { transferId: "1:other", operationType: "transfer", status: "awaiting_validation", sourceInstanceId: I,
		targetInstanceId: J, platformIndex: 7, platformUid: "boot-old:98", sourceExportId: "job-other" });
	assert.equal(plugin.lineage.owningSourceJob(I, facts({ platformIndex: 7, lineage: null, generation: null })), null, "an active transfer of another platform owned a reused index");
	plugin.activeTransfers.clear();
	plugin.pendingTransfers.set("1:job-b", intent("job-b"));
	assert.equal(plugin.lineage.owningSourceJob(I, facts()), null, "an ambiguous owner was recorded");
	plugin.pendingTransfers.clear();
	plugin.activeTransfers.set("1:live", { transferId: "1:live", operationType: "transfer", status: "awaiting_validation", sourceInstanceId: I,
		targetInstanceId: J, platformIndex: 3, lineage: L, sourceExportId: "job-live" });
	assert.equal(plugin.lineage.owningSourceJob(I, facts()), "job-live");
	const { verdicts } = await classify(plugin, [facts()]);
	assert.deepEqual([verdicts[0].verdict, verdicts[0].ownerJobId], ["in_transit", "job-live"]);
});

test("gallery batch lifecycle: the live pair restored after golden transfers classifies normal", async () => {
	const { plugin } = controllerHarness();
	const live = [facts({ platformIndex: 2, lineage: "lineage:live-boot:40", generation: 0, hubUnitNumber: 40, platformUid: "live-boot:40" }),
		facts({ platformIndex: 3, lineage: "lineage:live-boot:41", generation: 3, hubUnitNumber: 41, platformUid: "live-boot:41" }),
		facts({ platformIndex: 4, lineage: null, generation: null, hadIdentity: true, hubUnitNumber: 42, platformUid: "live-boot:42" })];
	await plugin.lineageRegistry.update(draft => {
		draft.set("lineage:live-boot:40", { instanceId: I, generation: 0, platformName: "a", forceName: "player", lastExportId: null, updatedAt: 1, source: "claim" });
		draft.set("lineage:live-boot:41", { instanceId: I, generation: 3, platformName: "b", forceName: "player", lastExportId: "2:t", updatedAt: 1, source: "transfer" });
		draft.set("lineage:golden-boot:40", { instanceId: J, generation: 1, platformName: "g", forceName: "player", lastExportId: "1:g", updatedAt: 1, source: "transfer" });
	});
	const restored = live.map(platform => ({ ...platform, journalHubMatch: true }));
	const { verdicts } = await classify(plugin, restored);
	assert.deepEqual(verdicts.map(verdict => verdict.verdict), ["normal", "normal", "normal"],
		"a coincidental golden-save journal record quarantined a live platform");
});


test("the conflict list links a quarantined platform to its latest completed delivery on this instance", async () => {
	const { plugin, presence } = controllerHarness({ recoveryReservations: new Map() });
	plugin.resolver = plugin.createResolver();
	presence.set(I, { success: true, epoch: EPOCH, platforms: [
		facts({ state: "quarantined", generation: 2 }),
		facts({ state: "quarantined", platformIndex: 4, platformUid: "boot-old:16", generation: 0 }),
	] });
	const record = (overrides) => ({ transferId: "x", operationType: "transfer", targetInstanceId: I, lineage: L, lineageGeneration: 1,
		status: "completed", completedAt: 10, ...overrides });
	Object.assign(plugin, {
		activeTransfers: new Map([["a", record({ transferId: "2:older", completedAt: 5 })]]),
		persistedTransactionLogs: [{ transferInfo: record({ transferId: "2:newer", completedAt: 20 }) },
			{ transferInfo: record({ transferId: "2:failed", status: "failed", completedAt: 30 }) },
			{ transferInfo: record({ transferId: "2:elsewhere", targetInstanceId: J, completedAt: 40 }) },
			{ transferInfo: record({ transferId: "2:other-trip", lineageGeneration: 2, completedAt: 50 }) },
			{ transferInfo: record({ transferId: "2:other-lineage", lineage: "lineage:x:1", completedAt: 60 }) },
			{ transferInfo: record({ transferId: "2:export", operationType: "export", completedAt: 70 }) }],
		auditIndex: new Map(),
	});
	const result = await plugin.handleListLineageConflictsRequest({ instanceId: I });
	assert.deepEqual(result.unavailable, []);
	assert.deepEqual(result.conflicts.map(c => [c.platformIndex, c.lastTransferId]), [[3, "2:newer"], [4, null]]);

	// The compact audit record must still identify the delivery after detail retention expires.
	const { buildAuditRow } = require("../dist/node/lib/history/audit-ledger");
	const info = plugin.persistedTransactionLogs[0].transferInfo;
	const row = buildAuditRow({ transferId: info.transferId, info, rowKind: "terminal", savedAt: 21 });
	plugin.auditIndex.set(row.transferId, row);
	plugin.persistedTransactionLogs = [];
	plugin.activeTransfers.clear();
	const retained = await plugin.handleListLineageConflictsRequest({ instanceId: I });
	assert.deepEqual(retained.conflicts.map(c => c.lastTransferId), ["2:newer", null]);
});
