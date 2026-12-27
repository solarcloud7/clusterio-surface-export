"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { LineageRegistry } = require("../dist/node/lib/lineage/lineage-registry");
const { LineageResolver } = require("../dist/node/lib/lineage/lineage-resolution");
const { resolutionActions } = require("../dist/node/shared/lineage-resolution");
const { hasUnresolvedPlatformOwnership } = require("../dist/node/shared/operation-lifecycle");
const messages = require("../dist/node/messages");

const I = 1, H = 2, L = "lineage:boot-old:15";

function candidate(overrides = {}) {
	return { platformIndex: 3, platformUid: "boot-old:15", hadIdentity: true, lineage: L, generation: 1, hubUnitNumber: 15,
		surfaceIndex: 8, platformName: "ship", forceName: "player", lockKind: "quarantine", jobOwns: false,
		journalUidMatch: false, journalHubMatch: false, protected: false, state: "quarantine", reason: "duplicate",
		ownerJobId: null, holderInstanceId: H, holderGeneration: 2, retiredExportId: null, resolutionRequestId: null, passengers: 2, ...overrides };
}

function entry(overrides = {}) {
	return { instanceId: H, generation: 2, platformName: "ship", forceName: "player", lastExportId: "2:x", updatedAt: 1, source: "transfer", ...overrides };
}

function cluster({ registry = new LineageRegistry(), candidates = { [I]: [candidate()] },
	holder = { present: true, platformIndex: 9, platformUid: "h:9", forceName: "enemy", passengers: 4 }, presence = {} } = {}) {
	const sent = [], errors = [];
	const storage = new Map();
	const behaviour = { lose: new Set(), jobIds: {}, jobState: {}, applyError: {}, deleteError: null, presenceError: null, reserved: new Set(), offline: new Set() };
	const counters = { prepare: 0, delete: 0, release: 0, mint: 0, restore: 0, authorize: 0, retarget: 0 };
	const host = {
		lineageRegistry: registry, pendingTransfers: new Map(), activeTransfers: new Map(), platformStorage: storage,
		storageLoadError: null, snapshotState: exportId => (storage.has(exportId) ? "saved" : "missing"),
		get recoveryReservations() { return new Map([...behaviour.reserved].map(id => [id, {}])); },
		logger: { warn() {}, info() {}, error: line => errors.push(line) },
		isInstanceOnline: id => !behaviour.offline.has(id) && !behaviour.reserved.has(id),
		instanceIds: () => [I, H],
		knownInstanceIds: () => [I, H, ...(behaviour.extraInstances ?? [])],
		lineageInTransit(lineage) {
			return !!lineage && ([...this.pendingTransfers.values()].some(intent => intent.lineage === lineage)
				|| [...this.activeTransfers.values()].some(transfer => transfer.lineage === lineage && hasUnresolvedPlatformOwnership(transfer)));
		},
		completedTransferFrom: () => false,
		owningSourceJob: () => null,
		async lineagePresence(wanted) {
			const results = new Map();
			for (const [holderId, set] of wanted) {
				for (const lineage of set) {
					results.set(`${holderId}\u0000${lineage}`, presence[holderId] ?? (behaviour.presenceError || behaviour.offline.has(holderId)
						? { state: "unknown", reason: behaviour.presenceError || "offline" }
						: holder.present ? { state: "present", passengers: holder.passengers } : { state: "absent" }));
				}
			}
			return results;
		},
		async send(instanceId, message) {
			const name = message.constructor.name;
			sent.push({ instanceId, name, message });
			const key = `${instanceId}:${name}:${message.step ?? ""}`;
			if (behaviour.lose.has(key)) { behaviour.lose.delete(key); throw Object.assign(new Error("Session Closed"), { code: "SessionLost" }); }
			if (name === "LineageCandidatesRequest") {
				return { success: true, epoch: `epoch-${instanceId}`, platforms: candidates[instanceId] ?? [] };
			}
			if (name === "LineagePresenceRequest") {
				if (behaviour.onDirectPresence) behaviour.onDirectPresence();
				return { success: true, lineages: message.lineages.map(lineage => ({ lineage, ...holder })) };
			}
			if (name === "ApplyLineageResolutionRequest") {
				if (behaviour.applyError[message.step]) return { success: false, error: behaviour.applyError[message.step] };
				if (message.step === "prepare_delete") {
					counters.prepare++;
					const jobId = behaviour.jobIds[instanceId] ?? `job-${instanceId}`;
					if (behaviour.storeSnapshot !== false) storage.set(`${instanceId}:${jobId}`, { exportId: `${instanceId}:${jobId}` });
					return { success: true, jobId };
				}
				if (message.step === "restore") {
					counters.restore++;
					return behaviour.restoreCommitted ? { success: false, committed: true, error: "The deletion is already committed" } : { success: true, restored: true };
				}
				if (message.step === "authorize") { counters.authorize++; return { success: true }; }
				if (message.step === "retarget") { counters.retarget++; return { success: true }; }
				if (message.step === "mint") { counters.mint++; return { success: true, lineage: `lineage:epoch-${instanceId}:15`, generation: 0 }; }
				counters.release++;
				return { success: true, platformUid: message.refreshIdentity ? `fresh:${message.platformUid}` : message.platformUid };
			}
			if (name === "JobsStatusRequest") {
				return { version: 1, epoch: "e", jobs: message.jobs.map(job => ({ jobId: job.jobId, state: behaviour.jobState[job.jobId] ?? "running" })) };
			}
			if (name === "DeleteSourcePlatformRequest") {
				counters.delete++;
				return behaviour.deleteError ? { success: false, error: behaviour.deleteError } : { success: true, passengers: [] };
			}
			throw new Error(`unexpected ${name}`);
		},
	};
	const resolver = new LineageResolver(host, messages, { snapshotWaitMs: 20, pollMs: 5 });
	return { host, resolver, sent, errors, storage, behaviour, counters, registry };
}

const request = (overrides = {}) => ({ instanceId: I, platformIndex: 3, platformUid: "boot-old:15", action: "keep_other", requestId: "req-00000001", ...overrides });

test("each live verdict offers only its own actions", () => {
	const table = {
		duplicate: ["keep_this", "keep_other", "new_platform"], rollback_other: ["adopt", "stale_copy"], unregistered: ["adopt", "stale_copy"],
		stale_self: ["adopt", "stale_copy"], ahead_of_registry: ["adopt", "stale_copy"], legacy_unclassified: ["new_platform", "stale_copy"],
		duplicate_local: ["stale_copy"], normal: ["release", "stale_copy"], no_identity: [],
		unverified: [], in_transit: [], unresolved_handoff: [],
	};
	for (const [verdict, actions] of Object.entries(table)) {
		const gate = resolutionActions(verdict, "quarantine");
		assert.deepEqual(gate.actions, actions, verdict);
		assert.equal(Boolean(gate.blocked), actions.length === 0, `${verdict} must explain a missing action`);
	}
	assert.deepEqual(resolutionActions("duplicate", "resolving").actions, [], "a copy in the middle of a resolution offered another action");
	for (const [state, flags] of [["tombstone", {}], ["quarantine", { journalUidMatch: true }], ["quarantine", { historyMatch: true }]]) {
		assert.deepEqual(resolutionActions("legacy_unclassified", state, flags).actions, ["stale_copy"],
			`new_platform was offered for a retired copy (${state} ${JSON.stringify(flags)})`);
	}
	assert.match(resolutionActions("no_identity", "quarantine").blocked, /no hub/);
});

test("resolution needs its own permission and listing only needs the page view", () => {
	assert.equal(messages.PERMISSIONS.RECOVERY_RESOLVE, "surface_export.recovery.resolve");
	assert.equal(messages.ResolvePlatformLineageRequest.permission, messages.PERMISSIONS.RECOVERY_RESOLVE);
	assert.notEqual(messages.ResolvePlatformLineageRequest.permission, messages.PERMISSIONS.TRANSFER_EXPORTS);
	assert.equal(messages.ListLineageConflictsRequest.permission, messages.PERMISSIONS.UI_VIEW);
	assert.equal(messages.ApplyLineageResolutionRequest.src, "controller");
	assert.equal(messages.LineageCandidatesRequest.dst, "instance");
});

test("the conflict list evaluates live, labels hints and marks unchecked servers", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	c.behaviour.offline.add(H);
	let listing = await c.resolver.list(null);
	assert.deepEqual(listing.unavailable.map(item => item.instanceId), [H]);
	assert.equal(listing.conflicts[0].liveVerdict, "unverified", "an offline holder was treated as absent");
	assert.deepEqual(listing.conflicts[0].actions, []);
	assert.match(listing.conflicts[0].hints.presence, /offline/);
	assert.equal(listing.conflicts[0].holderPresence, "unknown", "an offline holder was shown as missing or present");
	c.behaviour.offline.delete(H);
	listing = await c.resolver.list(I);
	assert.equal(listing.conflicts[0].liveVerdict, "duplicate", "a returning holder did not turn the stored verdict into a decision");
	assert.deepEqual(listing.conflicts[0].actions, ["keep_this", "keep_other", "new_platform"]);
	assert.equal(listing.conflicts[0].holderPassengers, 4, "the listing does not show who is aboard the other copy");
	assert.equal(listing.conflicts[0].storedReason, "duplicate");
	assert.equal(listing.conflicts[0].passengers, 2);
	assert.equal(c.registry.get(L).instanceId, H, "listing wrote to the registry");
	assert.deepEqual([listing.conflicts[0].holderPresence, listing.conflicts[0].holderPlatformName, listing.conflicts[0].holderLastTransferId],
		["present", "ship", "2:x"], "the listing does not describe the holder's copy and its last transfer");
});

test("the conflict list links only transfers, never resolution markers, and marks an absent holder", async () => {
	const c = cluster({ candidates: { [I]: [candidate({ reason: "rollback_other" })] }, presence: { [H]: { state: "absent" } } });
	await c.registry.update(draft => draft.set(L, entry({ lastExportId: "resolution:req-00000009", source: "resolution" })));
	const listing = await c.resolver.list(I);
	assert.equal(listing.conflicts[0].liveVerdict, "rollback_other");
	assert.equal(listing.conflicts[0].holderPresence, "absent");
	assert.equal(listing.conflicts[0].holderLastTransferId, null, "a resolution marker was offered as a transfer link");
	assert.equal(listing.conflicts[0].lastTransferId, null, "a host without transfer lookup invented a link");
});

test("the conflict list links each quarantined copy to the transfer that produced its trip", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	const asked = [];
	c.host.transferIntoTrip = (instanceId, lineage, generation) => { asked.push([instanceId, lineage, generation]); return "2:051_ship"; };
	const listing = await c.resolver.list(I);
	assert.deepEqual(asked, [[I, L, 1]], "the lookup did not use this copy's server, travel ID and trip");
	assert.equal(listing.conflicts[0].lastTransferId, "2:051_ship");
});

test("duplicate after rollback: keep-other snapshots and deletes only this copy through the source-delete path", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	const result = await c.resolver.resolve(request());
	assert.deepEqual([result.success, result.status, result.step], [true, "completed", "completed"]);
	assert.equal(result.snapshotExportId, "1:job-1");
	const steps = c.sent.filter(item => item.name !== "LineageCandidatesRequest").map(item => `${item.instanceId}:${item.name}:${item.message.step ?? ""}`);
	assert.deepEqual(steps, ["1:ApplyLineageResolutionRequest:prepare_delete", "1:DeleteSourcePlatformRequest:"]);
	const deletion = c.sent.find(item => item.name === "DeleteSourcePlatformRequest").message;
	assert.deepEqual([deletion.platformIndex, deletion.exportId], [3, "job-1"], "the deletion did not use the resolution snapshot job");
	assert.equal(c.sent.some(item => item.instanceId === H), false, "the other copy was touched");
	assert.deepEqual(c.registry.get(L), entry(), "the surviving copy's registry entry changed");
	const record = c.registry.resolution("req-00000001");
	assert.deepEqual([record.status, record.step, record.snapshotExportId, record.passengers], ["completed", "completed", "1:job-1", 2]);
});

test("keep-this deletes the other server's copy, then advances the registry and releases this copy", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	const result = await c.resolver.resolve(request({ action: "keep_this" }));
	assert.equal(result.status, "completed");
	const order = c.sent.filter(item => !["LineageCandidatesRequest", "LineagePresenceRequest"].includes(item.name))
		.map(item => `${item.instanceId}:${item.name}:${item.message.step ?? ""}`);
	assert.deepEqual(order, ["1:ApplyLineageResolutionRequest:authorize", "2:ApplyLineageResolutionRequest:prepare_delete",
		"2:DeleteSourcePlatformRequest:", "1:ApplyLineageResolutionRequest:release"]);
	const deletion = c.sent.find(item => item.name === "DeleteSourcePlatformRequest").message;
	assert.deepEqual([deletion.platformIndex, deletion.forceName], [9, "enemy"], "the other copy was deleted with this copy's force");
	assert.equal(result.passengers, 4, "the passenger count is not the deleted copy's");
	const listed = await cluster().resolver.list(I);
	assert.equal(listed.conflicts[0].holderPassengers, null, "an unverified holder reported passengers");
	const release = c.sent.find(item => item.message.step === "release").message;
	assert.deepEqual([release.lineage, release.generation], [L, 3]);
	assert.deepEqual([c.registry.get(L).instanceId, c.registry.get(L).generation, c.registry.get(L).source], [I, 3, "resolution"]);
});

test("adopt, new-platform and release commit the registry before the Lua release", async () => {
	let c = cluster({ candidates: { [I]: [candidate({ reason: "rollback_other" })] }, holder: { present: false } });
	await c.registry.update(draft => draft.set(L, entry()));
	let result = await c.resolver.resolve(request({ action: "adopt" }));
	assert.equal(result.status, "completed");
	assert.deepEqual([c.registry.get(L).instanceId, c.registry.get(L).generation], [I, 3]);
	assert.deepEqual([c.sent.at(-1).message.step, c.sent.at(-1).message.generation], ["release", 3]);
	assert.deepEqual(c.sent.filter(item => item.message.step).map(item => item.message.step), ["authorize", "release"]);
	c = cluster({ candidates: { [I]: [candidate({ lineage: null, generation: null, hadIdentity: false, journalHubMatch: true, reason: "legacy_unclassified" })] } });
	result = await c.resolver.resolve(request({ action: "new_platform" }));
	assert.equal(result.status, "completed");
	assert.deepEqual([c.registry.get("lineage:epoch-1:15").instanceId, c.registry.get("lineage:epoch-1:15").generation], [I, 0]);
	assert.deepEqual(c.sent.filter(item => item.message.step).map(item => item.message.step), ["authorize", "mint", "release"]);
	c = cluster({ candidates: { [I]: [candidate({ generation: 0, reason: "reconcile_error" })] } });
	result = await c.resolver.resolve(request({ action: "release" }));
	assert.equal(result.status, "completed");
	assert.deepEqual([c.registry.get(L)?.instanceId, c.registry.get(L)?.generation], [I, 0], "releasing a claim did not claim the lineage");
	assert.deepEqual(c.sent.filter(item => item.message.step).map(item => [item.message.step, item.message.lineage]), [["authorize", null], ["release", L]]);
	c = cluster({ candidates: { [I]: [candidate({ lineage: null, generation: null, reason: "reconcile_error" })] } });
	result = await c.resolver.resolve(request({ action: "release" }));
	assert.equal(result.status, "completed", result.error);
	assert.equal(c.registry.get("lineage:epoch-1:15")?.instanceId, I, "releasing an unminted claim did not claim its lineage");
	assert.deepEqual([c.sent.at(-1).message.lineage, c.sent.at(-1).message.generation], ["lineage:epoch-1:15", 0]);
	c = cluster({ candidates: { [I]: [candidate({ generation: 0, reason: "reconcile_error" })] } });
	const send = c.host.send.bind(c.host);
	c.host.send = async (id, message) => {
		if (message.step === "authorize") await c.registry.update(draft => draft.set(L, entry({ generation: 0, instanceId: H })));
		return send(id, message);
	};
	result = await c.resolver.resolve(request({ action: "release" }));
	assert.deepEqual([result.success, result.status], [false, "failed"], "a claim release ignored a competing claim");
	assert.match(result.error, /registry changed/);
	assert.equal(c.counters.release, 0);
	assert.equal(c.registry.get(L).instanceId, H);
});

test("keep both on a duplicate gives this copy a new lineage and touches neither the other copy nor its registry entry", async () => {
	const c = cluster({ candidates: { [I]: [candidate({ state: "tombstone", lockKind: "transfer", retiredExportId: "124_ship" })] } });
	await c.registry.update(draft => draft.set(L, entry()));
	const result = await c.resolver.resolve(request({ action: "new_platform" }));
	assert.deepEqual([result.success, result.status], [true, "completed"], result.error);
	const steps = c.sent.filter(item => item.message.step).map(item => [item.instanceId, item.message.step, item.message.lineage, item.message.generation, item.message.refreshIdentity]);
	assert.deepEqual(steps, [[I, "authorize", null, null, false], [I, "mint", L, null, false], [I, "release", "lineage:epoch-1:15", 0, true]],
		"the mint did not name the lineage it replaces, or the release did not refresh the retired identity");
	assert.equal(c.counters.delete, 0, "a copy was deleted");
	assert.equal(c.sent.some(item => item.instanceId === H), false, "the other server was touched");
	assert.deepEqual(c.registry.get(L), entry(), "the other copy's registry entry changed");
	assert.deepEqual([c.registry.get("lineage:epoch-1:15").instanceId, c.registry.get("lineage:epoch-1:15").generation], [I, 0]);
	const record = c.registry.resolution("req-00000001");
	assert.deepEqual([record.lineage, record.newGeneration, record.releasedUid], ["lineage:epoch-1:15", 0, "fresh:boot-old:15"],
		"the resolution did not record the fresh identity the release returned");
});

test("keep both fails closed when the minted lineage is the one the copies already share", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	const send = c.host.send.bind(c.host);
	c.host.send = async (id, message) => (message.step === "mint" ? { success: true, lineage: L, generation: 0 } : send(id, message));
	const result = await c.resolver.resolve(request({ action: "new_platform" }));
	assert.deepEqual([result.success, result.status], [false, "failed"]);
	assert.match(result.error, /equals the current one/);
	assert.equal(c.counters.release, 0, "a copy sharing its lineage was released");
	assert.deepEqual(c.registry.get(L), entry());
});

test("keep both refuses a new lineage that another claim took while minting", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	const send = c.host.send.bind(c.host);
	c.host.send = async (id, message) => {
		if (message.step === "mint") await c.registry.update(draft => draft.set("lineage:epoch-1:15", entry({ generation: 0, instanceId: H })));
		return send(id, message);
	};
	const result = await c.resolver.resolve(request({ action: "new_platform" }));
	assert.deepEqual([result.success, result.status], [false, "failed"]);
	assert.match(result.error, /registry changed/);
	assert.equal(c.counters.release, 0);
});

test("every Lua step carries one controller-issued token that listings never show", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	await c.resolver.resolve(request({ action: "keep_this" }));
	const tokens = new Set(c.sent.filter(item => item.name === "ApplyLineageResolutionRequest").map(item => item.message.token));
	assert.equal(tokens.size, 1);
	const [token] = tokens;
	assert.match(token, /^[0-9a-f]{64}$/);
	assert.equal(c.registry.resolution("req-00000001").token, token);
	const listing = await c.resolver.list(null);
	assert.equal(JSON.stringify(listing).includes(token), false, "the listing exposed the resolution token");
	const other = cluster();
	await other.registry.update(draft => draft.set(L, entry()));
	await other.resolver.resolve(request({ action: "keep_this" }));
	assert.notEqual(other.registry.resolution("req-00000001").token, token, "two resolutions shared a token");
});

test("adopt refuses unless every server that could hold a live copy answers absent", async () => {
	const cases = [
		["unregistered, another server present", { [H]: { state: "present" } }, null, /still has a copy/],
		["unregistered, another server unknown", { [H]: { state: "unknown", reason: "offline" } }, null, /could not rule out/],
		["ahead_of_registry, holder present", { [H]: { state: "present" } }, entry({ generation: 0 }), /still has a copy/],
		["ahead_of_registry, holder unknown", { [H]: { state: "unknown", reason: "timeout" } }, entry({ generation: 0 }), /could not rule out/],
	];
	for (const [label, presence, registered, expected] of cases) {
		const c = cluster({ candidates: { [I]: [candidate({ generation: 1, reason: "unregistered" })] }, presence });
		if (registered) await c.registry.update(draft => draft.set(L, registered));
		const result = await c.resolver.resolve(request({ action: "adopt" }));
		assert.equal(result.success, false, label);
		assert.match(result.error, expected, label);
		assert.equal(c.counters.authorize + c.counters.release, 0, `${label} still acted`);
		assert.equal(c.registry.resolution("req-00000001"), undefined, label);
	}
	const c = cluster({ candidates: { [I]: [candidate({ generation: 1, reason: "unregistered" })] }, presence: { [H]: { state: "absent" } } });
	const result = await c.resolver.resolve(request({ action: "adopt" }));
	assert.equal(result.status, "completed");
});

test("every adopt asks every other known server, including one with the plugin disabled", async () => {
	for (const [verdict, registered, generation] of [["ahead_of_registry", entry({ generation: 1 }), 2], ["stale_self", entry({ instanceId: I, generation: 3 }), 1],
		["rollback_other", entry(), 2]]) {
		const X = 7;
		const c = cluster({ candidates: { [I]: [candidate({ generation, reason: verdict })] }, presence: { [H]: { state: "absent" }, [X]: { state: "present" } } });
		c.behaviour.extraInstances = [X];
		await c.registry.update(draft => draft.set(L, registered));
		const result = await c.resolver.resolve(request({ action: "adopt" }));
		assert.equal(result.success, false, `${verdict}: adopt asked only the registry holder`);
		assert.match(result.error, /Instance 7 still has a copy/, verdict);
		assert.equal(c.counters.authorize + c.counters.release, 0);
		const offline = cluster({ candidates: { [I]: [candidate({ generation, reason: verdict })] }, presence: { [H]: { state: "absent" } } });
		offline.behaviour.extraInstances = [X];
		offline.behaviour.offline.add(X);
		await offline.registry.update(draft => draft.set(L, registered));
		const refused = await offline.resolver.resolve(request({ action: "adopt" }));
		assert.equal(refused.success, false, `${verdict}: an instance that cannot answer was treated as holding no copy`);
		assert.match(refused.error, /Instance 7 could not rule out/);
	}
});

test("a candidate that shares its lineage with another local copy is duplicate_local", async () => {
	const c = cluster({ candidates: { [I]: [candidate({ generation: 3, reason: "ahead_of_registry", localCopy: true })] }, holder: { present: false } });
	await c.registry.update(draft => draft.set(L, entry({ instanceId: I, generation: 2 })));
	const listing = await c.resolver.list(I);
	assert.equal(listing.conflicts[0].liveVerdict, "duplicate_local");
	assert.deepEqual(listing.conflicts[0].actions, ["stale_copy"]);
	const result = await c.resolver.resolve(request({ action: "adopt" }));
	assert.equal(result.success, false);
	assert.equal(c.registry.get(L).generation, 2, "adopt committed the registry for a copy Lua refuses to release");
});

test("every action re-checks at action time and refuses on any uncertainty", async () => {
	const refusals = [
		["an action the verdict does not offer", c => {}, { action: "adopt" }, /not available for a duplicate/],
		["an unverified holder", c => { c.behaviour.presenceError = "Session Closed"; }, {}, /not available for a unverified copy/],
		["a copy with a transfer in flight", c => { c.host.pendingTransfers.set("1:t", { transferId: "1:t", lineage: L, sourceInstanceId: H, targetInstanceId: I, sourcePlatformIndex: 5 }); }, {}, /in_transit|in flight/],
		["a copy owned by an unresolved handoff", c => { c.host.pendingTransfers.set("1:u", { transferId: "1:u", sourceInstanceId: I, targetInstanceId: H, sourcePlatformIndex: 3 }); }, {}, /unresolved|owns this copy/],
		["a changed identity", c => {}, { platformUid: "boot-new:15" }, /changed or is no longer quarantined/],
		["a reconciling instance", c => { c.behaviour.reserved.add(I); c.host.isInstanceOnline = () => true; }, {}, /reconciling its loaded save/],
		["a transfer that starts after evaluation", c => {
			c.behaviour.onDirectPresence = () => { c.host.pendingTransfers.set("2:t", { transferId: "2:t", lineage: L, sourceInstanceId: H, targetInstanceId: 3, sourcePlatformIndex: 9 }); };
		}, { action: "keep_this" }, /in flight/],
		["a registry change after evaluation", c => {
			c.behaviour.onDirectPresence = () => { void c.registry.update(draft => draft.set(L, entry({ generation: 3, lastExportId: "2:y" }))); };
		}, { action: "keep_this" }, /registry changed/],
	];
	for (const [label, arrange, overrides, expected] of refusals) {
		const c = cluster();
		await c.registry.update(draft => draft.set(L, entry()));
		arrange(c);
		const result = await c.resolver.resolve(request(overrides));
		assert.equal(result.success, false, label);
		assert.match(result.error, expected, label);
		assert.equal(result.refused, true, `${label} was not called a refusal`);
		assert.deepEqual(c.errors, [], `${label} was logged as an error of the controller`);
		assert.equal(c.counters.prepare + c.counters.delete + c.counters.release, 0, `${label} still acted`);
		assert.equal(c.registry.resolution("req-00000001"), undefined, `${label} was recorded`);
	}
});

test("a request ID is bound to one resolution and concurrent retries share one run", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	const [first, second] = await Promise.all([c.resolver.resolve(request()), c.resolver.resolve(request())]);
	assert.equal(first.status, "completed");
	assert.deepEqual(second, first);
	assert.equal(c.counters.prepare, 1);
	const other = await c.resolver.resolve(request({ action: "keep_this" }));
	assert.equal(other.success, false);
	assert.match(other.error, /already belongs to another resolution/);
	const replay = await c.resolver.resolve(request());
	assert.equal(replay.status, "completed");
	assert.equal(c.counters.delete, 1, "a completed resolution was run again");
});

test("lost replies resume from the last confirmed step with the same request ID", async () => {
	for (const lost of ["1:ApplyLineageResolutionRequest:prepare_delete", "1:DeleteSourcePlatformRequest:"]) {
		const c = cluster();
		await c.registry.update(draft => draft.set(L, entry()));
		c.behaviour.lose.add(lost);
		const pending = await c.resolver.resolve(request());
		assert.deepEqual([pending.success, pending.status], [true, "in_progress"], lost);
		assert.match(pending.error, /reply was not received/);
		const resumed = await c.resolver.resolve(request());
		assert.equal(resumed.status, "completed", lost);
		assert.equal(c.counters.delete, 1);
	}
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	c.behaviour.lose.add("1:ApplyLineageResolutionRequest:release");
	const pending = await c.resolver.resolve(request({ action: "keep_this" }));
	assert.equal(pending.step, "committed");
	assert.equal(c.registry.get(L).generation, 3);
	const resumed = await c.resolver.resolve(request({ action: "keep_this" }));
	assert.equal(resumed.status, "completed");
	assert.equal(c.registry.get(L).generation, 3, "a retried commit advanced the generation twice");
	assert.equal(c.counters.delete, 1, "a retried release deleted the other copy again");
});

test("a controller restart resumes the persisted resolution instead of starting another", async t => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lineage-resolution-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, "registry.json");
	const registry = new LineageRegistry();
	await registry.load(file);
	await registry.update(draft => draft.set(L, entry()));
	const c = cluster({ registry });
	c.behaviour.storeSnapshot = false;
	const waiting = await c.resolver.resolve(request());
	assert.deepEqual([waiting.status, waiting.step], ["in_progress", "snapshot"]);
	const reloaded = new LineageRegistry();
	await reloaded.load(file);
	assert.equal(reloaded.resolution("req-00000001").jobId, "job-1");
	const restarted = cluster({ registry: reloaded });
	restarted.storage.set("1:job-1", { exportId: "1:job-1" });
	const done = await restarted.resolver.resolve(request());
	assert.equal(done.status, "completed");
	assert.equal(restarted.counters.prepare, 0, "a resumed resolution took a second snapshot");
	assert.equal(restarted.counters.delete, 1);
});

test("a failed snapshot ends the resolution without deleting", async () => {
	let c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	c.behaviour.storeSnapshot = false;
	c.behaviour.jobState["job-1"] = "failed";
	let result = await c.resolver.resolve(request());
	assert.deepEqual([result.success, result.status], [false, "failed"]);
	assert.match(result.error, /snapshot failed/);
	assert.equal(c.counters.delete, 0);
	assert.equal(c.counters.restore, 1, "a failed snapshot left the copy under the resolution lock");
	c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	c.behaviour.deleteError = "source evacuation not confirmed";
	result = await c.resolver.resolve(request());
	assert.deepEqual([result.success, result.status, result.step], [true, "in_progress", "delete"]);
	assert.match(result.error, /evacuation not confirmed/);
});

test("keep-this whose registry changed after the other copy was deleted leaves this copy quarantined", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	const send = c.host.send.bind(c.host);
	c.host.send = async (id, message) => {
		const reply = await send(id, message);
		if (message.constructor.name === "DeleteSourcePlatformRequest") {
			await c.registry.update(draft => draft.set(L, entry({ generation: 5, lastExportId: "9:z" })));
		}
		return reply;
	};
	const result = await c.resolver.resolve(request({ action: "keep_this" }));
	assert.deepEqual([result.success, result.status], [false, "failed"]);
	assert.match(result.error, /registry changed.*stays quarantined/);
	assert.equal(c.counters.release, 0, "a copy was released against a changed registry");
});

test("a snapshot that failed, was interrupted or is unknown abandons the resolution and restores the copy's protection", async () => {
	for (const state of ["failed", "interrupted", "unavailable"]) {
		const c = cluster();
		await c.registry.update(draft => draft.set(L, entry()));
		c.behaviour.storeSnapshot = false;
		c.behaviour.jobState["job-1"] = state;
		const result = await c.resolver.resolve(request());
		assert.deepEqual([result.success, result.status], [false, "failed"], state);
		assert.equal(c.counters.restore, 1, `${state} left the copy under the resolution lock`);
		assert.equal(c.counters.delete, 0);
		assert.match(result.error, /nothing was deleted/);
	}
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	c.behaviour.storeSnapshot = false;
	c.behaviour.jobState["job-1"] = "failed";
	c.behaviour.lose.add("1:ApplyLineageResolutionRequest:restore");
	const pending = await c.resolver.resolve(request());
	assert.deepEqual([pending.success, pending.status, pending.step], [true, "in_progress", "abandon"]);
	assert.match(pending.error, /restoring the copy's protection is pending/);
	const retried = await c.resolver.resolve(request());
	assert.deepEqual([retried.status, retried.step], ["failed", "failed"]);
	assert.equal(c.counters.delete, 0);
});

test("an unexpected error is logged with its stack, is not called a refusal, and the same request continues the same step", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	const { snapshotState } = c.host;
	c.host.snapshotState = () => { throw new TypeError("Cannot read properties of undefined"); };
	const stopped = await c.resolver.resolve(request());
	assert.deepEqual([stopped.success, stopped.refused, stopped.status, stopped.step], [false, undefined, "in_progress", "snapshot"]);
	assert.match(stopped.error, /controller had a problem.*log.*Retry continues the same step/);
	assert.doesNotMatch(stopped.error, /Cannot read/, "the raw error belongs in the log");
	assert.equal(c.errors.length, 1);
	assert.match(c.errors[0], /req-00000001[^]*TypeError: Cannot read properties of undefined\n\s+at /);

	c.host.snapshotState = snapshotState;
	assert.equal((await c.resolver.resolve(request())).status, "completed");
	assert.deepEqual([c.counters.prepare, c.counters.delete], [1, 1], "the copy was locked or deleted a second time");
});

test("a server that does not answer is named, and is not called a refusal or a problem of the controller", async () => {
	for (const [instanceId, action, lost] of [[I, "keep_other", "LineageCandidatesRequest"], [H, "keep_this", "LineagePresenceRequest"]]) {
		const c = cluster();
		await c.registry.update(draft => draft.set(L, entry()));
		c.behaviour.lose.add(`${instanceId}:${lost}:`);
		const stopped = await c.resolver.resolve(request({ action }));
		assert.deepEqual([stopped.success, stopped.refused], [false, undefined]);
		assert.match(stopped.error, new RegExp(`^Instance ${instanceId} did not answer`));
		assert.deepEqual(c.errors, []);
		assert.equal(c.registry.resolution("req-00000001"), undefined);
	}
});

test("an unexpected error before anything was saved says that nothing changed, because there is no step to continue", async () => {
	const c = cluster({ candidates: { [I]: [null] } });
	const stopped = await c.resolver.resolve(request());
	assert.deepEqual([stopped.success, stopped.refused, stopped.status], [false, undefined, undefined]);
	assert.match(stopped.error, /controller had a problem.*Nothing was changed/);
	assert.doesNotMatch(stopped.error, /Retry continues/);
	assert.equal(c.errors.length, 1);
	assert.equal(c.registry.resolution("req-00000001"), undefined);
});

test("an unexpected error while a resolution is abandoned does not advise a retry, which would go on with the deletion", async () => {
	const c = cluster();
	await c.registry.update(draft => draft.set(L, entry()));
	c.behaviour.lose.add("1:DeleteSourcePlatformRequest:");
	assert.equal((await c.resolver.resolve(request())).step, "delete");
	const { isInstanceOnline } = c.host;
	c.host.isInstanceOnline = () => { throw new TypeError("broken"); };
	const stopped = await c.resolver.abandon("req-00000001");
	assert.deepEqual([stopped.success, stopped.refused, stopped.status], [false, undefined, "in_progress"]);
	assert.match(stopped.error, /controller had a problem.*Abandon it again/);
	assert.doesNotMatch(stopped.error, /Retry continues/);
	c.host.isInstanceOnline = isInstanceOnline;
	assert.equal((await c.resolver.abandon("req-00000001")).status, "failed");
	assert.equal(c.counters.delete, 0);
});

test("a resolution that failed or could not be saved is not called a refusal", async () => {
	const failed = cluster();
	await failed.registry.update(draft => draft.set(L, entry()));
	failed.behaviour.storeSnapshot = false;
	failed.behaviour.jobState["job-1"] = "failed";
	assert.equal((await failed.resolver.resolve(request())).refused, undefined);
	const unsaved = cluster();
	await unsaved.registry.update(draft => draft.set(L, entry()));
	unsaved.registry.write = async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); };
	const stopped = await unsaved.resolver.resolve(request());
	assert.deepEqual([stopped.success, stopped.refused], [false, undefined]);
	assert.match(stopped.error, /free space/);
	assert.deepEqual(unsaved.errors, [], "a full disk has its own text and its own log line");
});
