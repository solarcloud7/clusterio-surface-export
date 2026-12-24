import test from "node:test";
import assert from "node:assert/strict";
import { main, matchInstance, parseConfigList, parseModPackShow, planChanges, readLive } from "../../tools/clusterio/reconcile.mjs";

const SHOW = `id: 7
name: Space Age 2.1.20 - Test
description:
factorioVersion: 2.1.20
mods:
  ? base 2.1.20
  ? space-age 2.1.20
  surfexp_gateways 0.6.12 (a96c8f968f260f7c6aff1880e7394bdb1853f75d)
  (disabled) FluidMustFlow 1.5.0 (6c576d8d354cf930a64d79819af8f9b002583792)
settings:
  startup:
    example-startup-string: "first"
  runtime-global:
    surfexp-platform-boarding: true
  runtime-per-user:
exportManifest:
  assets:
    settings: settings.x.json
updatedAtMs: 1
isDeleted: false`;

const desired = {
	modPack: {
		name: "Space Age 2.1.20 - Test", factorioVersion: "2.1.20",
		mods: { base: "2.1.20", "space-age": "2.1.20", surfexp_gateways: "0.6.12", FluidMustFlow: "1.5.0" },
		sha1: { surfexp_gateways: "a96c8f968f260f7c6aff1880e7394bdb1853f75d", FluidMustFlow: "6c576d8d354cf930a64d79819af8f9b002583792" },
		settings: { startup: { "example-startup-string": "first" }, "runtime-global": { "surfexp-platform-boarding": true } },
	},
	controller: { "surface_export.platform_source_of_truth": "plugin_history" },
	instances: { fact1: { "surface_export.debug_mode": false } },
};
const hashes = { surfexp_gateways: "a96c8f968f260f7c6aff1880e7394bdb1853f75d", FluidMustFlow: "6c576d8d354cf930a64d79819af8f9b002583792" };
const modFile = (name, version) => ({ container: `/clusterio/seed-data/mods/${name}_${version}.zip`, sha1: hashes[name] });

function liveWith(overrides = {}) {
	return {
		packs: [{ id: 7, name: "Space Age 2.1.20 - Test" }],
		packDetails: { 7: parseModPackShow(SHOW) },
		mods: new Set(["surfexp_gateways_0.6.12", "FluidMustFlow_1.5.0"]),
		modSha1: { "surfexp_gateways_0.6.12": hashes.surfexp_gateways, "FluidMustFlow_1.5.0": hashes.FluidMustFlow },
		controller: { "surface_export.platform_source_of_truth": "plugin_history", "controller.default_mod_pack_id": 7 },
		instances: { fact1: { "surface_export.debug_mode": false, "factorio.mod_pack_id": 7 } },
		...overrides,
	};
}

test("mod pack show and config list output parse into structured state", () => {
	const pack = parseModPackShow(SHOW);
	assert.equal(pack.id, 7);
	assert.equal(pack.factorioVersion, "2.1.20");
	assert.deepEqual(pack.mods.base, { version: "2.1.20", enabled: true, sha1: undefined, stored: "missing" });
	assert.deepEqual(pack.mods.FluidMustFlow, { version: "1.5.0", enabled: false, sha1: "6c576d8d354cf930a64d79819af8f9b002583792", stored: "ok" });
	assert.deepEqual(pack.settings, { startup: { "example-startup-string": "first" }, "runtime-global": { "surfexp-platform-boarding": true }, "runtime-per-user": {} });
	assert.deepEqual(parseConfigList('instance.name "fact1"\ninstance.id 42\nsurface_export.debug_mode false\n'),
		{ "instance.name": "fact1", "instance.id": 42, "surface_export.debug_mode": false });
});

test("a missing pack plans uploads, a pinned create and deferred instance pointers", () => {
	const result = planChanges(desired, liveWith({ packs: [], packDetails: {}, mods: new Set() }), { modFile });
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.actions.map(action => action.argv.slice(0, 3)), [
		["mod", "upload", "/clusterio/seed-data/mods/surfexp_gateways_0.6.12.zip"],
		["mod", "upload", "/clusterio/seed-data/mods/FluidMustFlow_1.5.0.zip"],
		["mod-pack", "create", "Space Age 2.1.20 - Test"],
		["instance", "config", "set"],
		["controller", "config", "set"],
	]);
	const create = result.actions[2].argv;
	assert.ok(create.includes("surfexp_gateways:0.6.12:a96c8f968f260f7c6aff1880e7394bdb1853f75d"));
	assert.ok(create.join(" ").includes("--string-setting startup example-startup-string first"));
	assert.ok(create.join(" ").includes("--bool-setting runtime-global surfexp-platform-boarding true"));
	assert.equal(result.actions[3].packId, "Space Age 2.1.20 - Test");
	assert.deepEqual(result.actions[4].argv, ["controller", "config", "set", "controller.default_mod_pack_id", "<id of new pack>"]);
	assert.equal(result.actions[4].packId, "Space Age 2.1.20 - Test");
	assert.deepEqual(result.restart, ["fact1"]);
	assert.ok(result.exportNeeded);
});

test("a cluster that matches plans nothing; drift plans only the differences", () => {
	const enabled = liveWith();
	enabled.packDetails[7].mods.FluidMustFlow.enabled = true;
	assert.deepEqual(planChanges(desired, enabled, { modFile }).actions, []);
	const drift = planChanges(desired, liveWith({ controller: { "surface_export.platform_source_of_truth": "save_game", "controller.default_mod_pack_id": 7 } }), { modFile });
	assert.deepEqual(drift.actions.map(action => action.argv), [
		["mod-pack", "edit", "7", "--add-mods", "FluidMustFlow:1.5.0:6c576d8d354cf930a64d79819af8f9b002583792"],
		["controller", "config", "set", "surface_export.platform_source_of_truth", "plugin_history"],
	]);
	assert.deepEqual(drift.restart, ["fact1"], "a content change to the pack fact1 runs needs a restart even though its pack id is unchanged");
});

test("a missing or mismatched local mod blocks the plan instead of uploading the wrong bytes", () => {
	const missing = planChanges(desired, liveWith(), { modFile: name => name === "FluidMustFlow" ? { error: "FluidMustFlow_1.5.0.zip is not in docker/seed-data/mods" } : modFile(name, "0.6.12") });
	assert.match(missing.errors.join("\n"), /FluidMustFlow_1\.5\.0\.zip is not in/);
	const wrong = planChanges(desired, liveWith(), { modFile: (name, version) => ({ ...modFile(name, version), sha1: "0".repeat(40) }) });
	assert.equal(wrong.errors.length, 2);
	assert.match(wrong.errors[0], /does not match the pinned/);
});

test("apply needs --yes, resolves the new pack id after creating it, and re-plans", async () => {
	const out = { text: "", write(chunk) { this.text += chunk; } };
	const err = { text: "", write(chunk) { this.text += chunk; } };
	assert.equal(await main(["apply", "--cluster", "vm", "--desired", "d.json"], { out, err, read: () => desired, run: async () => 0 }), 2);
	assert.match(err.text, /pass --yes/);
	const state = { packs: [], created: false, calls: [], fact1Pack: undefined, defaultPack: 1 };
	const transport = { ctl: (...args) => {
		state.calls.push(args);
		if (args[0] === "mod-pack" && args[1] === "list") return state.created ? "id | name\n---\n9 | Space Age 2.1.20 - Test\n" : "id | name\n---\n";
		if (args[0] === "mod-pack" && args[1] === "create") { state.created = true; return ""; }
		if (args[0] === "mod-pack" && args[1] === "show") {
			return SHOW.replace("id: 7", "id: 9").replace("(disabled) FluidMustFlow", "FluidMustFlow");
		}
		if (args[0] === "mod" && args[1] === "list") return "name | version\n---\nsurfexp_gateways | 0.6.12\nFluidMustFlow | 1.5.0\n";
		if (args[0] === "mod" && args[1] === "show") return `name: ${args[2]}\nversion: ${args[3]}\nsha1: ${hashes[args[2]]}\n`;
		if (args[0] === "controller" && args[2] === "set") { state.defaultPack = Number(args[4]); return ""; }
		if (args[0] === "controller") return `surface_export.platform_source_of_truth "plugin_history"\ncontroller.default_mod_pack_id ${state.defaultPack}\n`;
		if (args[0] === "instance" && args[1] === "list") return "name | status\n---\nfact1 | running\n";
		if (args[0] === "instance" && args[2] === "list") return `surface_export.debug_mode false\nfactorio.mod_pack_id ${state.fact1Pack ?? 1}\n`;
		if (args[0] === "instance" && args[2] === "set") { state.fact1Pack = Number(args[5]); return ""; }
		return "";
	} };
	const code = await main(["apply", "--cluster", "vm", "--desired", "d.json", "--yes"], { out, err, read: () => desired, run: async (_, fn) => fn(transport), modFile });
	assert.equal(code, 4, "configuration converged but the restart is still pending");
	assert.deepEqual(state.calls.find(call => call[2] === "set"), ["instance", "config", "set", "fact1", "factorio.mod_pack_id", "9"]);
	assert.deepEqual(state.calls.find(call => call[0] === "controller" && call[2] === "set"), ["controller", "config", "set", "controller.default_mod_pack_id", "9"]);
	assert.match(out.text, /Configuration: converged/);
	assert.match(out.text, /Runtime: RESTART REQUIRED for fact1; the running games still use their previous configuration/);
	assert.ok(!state.calls.some(call => call[1] === "restart"), "nothing is restarted without --restart");

	state.created = false; state.fact1Pack = undefined; state.defaultPack = 1; state.calls.length = 0; out.text = "";
	const restarted = await main(["apply", "--cluster", "vm", "--desired", "d.json", "--yes", "--restart"],
		{ out, err, read: () => desired, run: async (_, fn) => fn(transport), modFile, sleep: async () => {}, pollAttempts: 2 });
	assert.equal(restarted, 0, out.text);
	assert.deepEqual(state.calls.filter(call => call[1] === "restart"), [["instance", "restart", "fact1"]]);
	assert.match(out.text, /Runtime: restarted and running: fact1\. The loaded mods and settings were not read back/);
});

test("stored bytes that differ from the pin block the plan; a stale or missing pack pin is repaired", () => {
	const wrongStored = planChanges(desired, liveWith({ modSha1: { "surfexp_gateways_0.6.12": "b".repeat(40), "FluidMustFlow_1.5.0": hashes.FluidMustFlow } }), { modFile });
	assert.match(wrongStored.errors.join("\n"), /stores surfexp_gateways 0\.6\.12 with sha1 b{40}, but the local ZIP is a96c8f/);
	assert.ok(!wrongStored.actions.some(action => action.argv[1] === "upload"), "a stored version is never overwritten");
	const unreadable = planChanges(desired, liveWith({ modSha1: {} }), { modFile });
	assert.match(unreadable.errors.join("\n"), /could not read the stored sha1/);
	const unpinned = liveWith();
	unpinned.packDetails[7].mods.FluidMustFlow.enabled = true;
	delete unpinned.packDetails[7].mods.surfexp_gateways.sha1;
	const repin = planChanges(desired, unpinned, { modFile });
	assert.deepEqual(repin.actions.map(action => action.argv), [["mod-pack", "edit", "7", "--add-mods", "surfexp_gateways:0.6.12:a96c8f968f260f7c6aff1880e7394bdb1853f75d"]]);
	assert.deepEqual(repin.restart, ["fact1"]);
	const flagged = parseModPackShow(SHOW.replace("  surfexp_gateways 0.6.12", "  ! surfexp_gateways 0.6.12"));
	assert.equal(flagged.mods.surfexp_gateways.stored, "checksum-mismatch");
});

test("the controller default mod pack follows the desired pack without restarting anything", () => {
	const stale = liveWith({ controller: { "surface_export.platform_source_of_truth": "plugin_history", "controller.default_mod_pack_id": 3 } });
	stale.packDetails[7].mods.FluidMustFlow.enabled = true;
	const result = planChanges(desired, stale, { modFile });
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.actions.map(action => action.argv), [["controller", "config", "set", "controller.default_mod_pack_id", "7"]]);
	assert.deepEqual(result.restart, []);
	assert.equal(result.exportNeeded, false);
	assert.deepEqual(planChanges({ ...desired, defaultModPack: false }, stale, { modFile }).actions, []);
	const explicit = { ...desired, controller: { ...desired.controller, "controller.default_mod_pack_id": 3 } };
	assert.deepEqual(planChanges(explicit, stale, { modFile }).actions, []);
});

test("a startup-setting change on an assigned pack restarts only the instances on that pack", () => {
	const live = liveWith({ instances: { fact1: { "surface_export.debug_mode": false, "factorio.mod_pack_id": 7 }, fact2: { "factorio.mod_pack_id": 3 } } });
	live.packDetails[7].mods.FluidMustFlow.enabled = true;
	live.packDetails[7].settings.startup["example-startup-string"] = "second";
	const result = planChanges({ ...desired, instances: { fact1: {}, fact2: {} }, instanceModPack: false }, live, { modFile });
	assert.deepEqual(result.actions.map(action => action.argv.slice(0, 3)), [["mod-pack", "edit", "7"]]);
	assert.deepEqual(result.restart, ["fact1"]);
});

test("host config is planned by name and only where it differs", () => {
	const withHosts = { ...desired, hosts: { "clusterio-host-1": { "host.public_address": "fact1.example" } } };
	const enabled = liveWith({ hosts: { "clusterio-host-1": { "host.public_address": "localhost" } } });
	enabled.packDetails[7].mods.FluidMustFlow.enabled = true;
	const result = planChanges(withHosts, enabled, { modFile });
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.actions.map(action => action.argv), [
		["host", "config", "set", "clusterio-host-1", "host.public_address", "fact1.example"],
	]);
	const missing = planChanges(withHosts, liveWith({ hosts: {} }), { modFile });
	assert.match(missing.errors.join("\n"), /host clusterio-host-1 is not connected/);
});

test("gateway links are planned as pairs: a missing pair is linked, an unlisted one unlinked, a listed one left alone", () => {
	const live = liveWith({ instanceIds: { fact1: 1, fact2: 2, fact3: 3, fact4: 4 }, gateways: { links: [[1, 2], [3, 4]] } });
	live.packDetails[7].mods.FluidMustFlow.enabled = true;
	const result = planChanges({ ...desired, gatewayLinks: [["fact2", "fact1"], ["fact1", "fact3"]] }, live, { modFile });
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.actions.map(action => action.argv), [
		["surface-export", "set-gateway-links", "link", "1", "3"],
		["surface-export", "set-gateway-links", "unlink", "3", "4"],
	]);
	assert.deepEqual(result.actions.map(action => action.describe), ["link fact1 and fact3", "unlink fact3 and fact4 (not in gatewayLinks)"]);
	assert.deepEqual(result.restart, [], "a link change reaches the running servers without a restart");
	assert.deepEqual(planChanges({ ...desired, gatewayLinks: [["fact1", "fact2"], ["fact3", "fact4"]] }, live, { modFile }).actions, []);
	assert.deepEqual(planChanges({ ...desired, gatewayLinks: [] }, live, { modFile }).actions.map(action => action.argv.slice(2)),
		[["unlink", "1", "2"], ["unlink", "3", "4"]], "an empty list unlinks every server");
	assert.equal(planChanges(desired, live, { modFile }).actions.length, 0, "a desired file without gatewayLinks leaves links alone");
});

test("an unknown server, a self-link, a pair listed twice, the old shape or unreadable controller links block the link plan", () => {
	const live = liveWith({ instanceIds: { fact1: 1, fact2: 2 }, gateways: { links: [] } });
	const plan = gatewayLinks => planChanges({ ...desired, gatewayLinks }, live, { modFile });
	assert.match(plan([["fact1", "fact9"]]).errors.join("\n"), /gateway link fact1 - fact9: fact9 is not an instance on the cluster/);
	assert.match(plan([["fact1", "fact1"]]).errors.join("\n"), /links a server to itself/);
	assert.match(plan([["fact1", "fact2"], ["fact2", "fact1"]]).errors.join("\n"), /gateway link fact2 - fact1 is listed twice/);
	assert.match(plan([["fact1"]]).errors.join("\n"), /is not a pair of instance names/);
	assert.match(plan({ fact1: { surfexp_gateway_hub: ["fact2"] } }).errors.join("\n"), /gatewayLinks must be a list of \[instance, instance\] name pairs/);
	const unreadable = planChanges({ ...desired, gatewayLinks: [["fact1", "fact2"]] },
		liveWith({ instanceIds: { fact1: 1, fact2: 2 }, gateways: { links: [], linkError: "Gateway links in x are unreadable" } }), { modFile });
	assert.match(unreadable.errors.join("\n"), /the controller cannot read its gateway links: Gateway links in x are unreadable/);
	const partial = planChanges({ ...desired, gatewayLinks: [["fact1", "fact9"]] },
		liveWith({ instanceIds: { fact1: 1, fact2: 2 }, gateways: { links: [[1, 2]] } }), { modFile });
	for (const result of [plan([["fact1", "fact9"]]), unreadable, partial]) {
		assert.equal(result.actions.some(action => action.argv.includes("set-gateway-links")), false);
	}
});

test("apply links and unlinks through the plugin command and the re-plan reads the links back", async () => {
	const state = { links: [[1, 3]], calls: [] };
	const transport = { ctl: (...args) => {
		state.calls.push(args);
		if (args[0] === "surface-export" && args[1] === "gateways") return `${JSON.stringify({ links: state.links })}\n`;
		if (args[0] === "surface-export" && args[1] === "set-gateway-links") {
			const pair = [Number(args[3]), Number(args[4])].sort((a, b) => a - b);
			state.links = args[2] === "link" ? [...state.links, pair] : state.links.filter(link => link.join() !== pair.join());
			return "";
		}
		if (args[0] === "instance" && args[1] === "list") return "name | id | status\n---\nfact1 | 1 | running\nfact2 | 2 | running\nfact3 | 3 | running\n";
		if (args[0] === "instance" && args[2] === "list") return "surface_export.debug_mode false\nfactorio.mod_pack_id 7\n";
		if (args[0] === "mod-pack" && args[1] === "list") return "id | name\n---\n7 | Space Age 2.1.20 - Test\n";
		if (args[0] === "mod-pack" && args[1] === "show") return SHOW.replace("(disabled) FluidMustFlow", "FluidMustFlow");
		if (args[0] === "mod" && args[1] === "list") return "name | version\n---\nsurfexp_gateways | 0.6.12\nFluidMustFlow | 1.5.0\n";
		if (args[0] === "mod" && args[1] === "show") return `sha1: ${hashes[args[2]]}\n`;
		if (args[0] === "controller") return 'surface_export.platform_source_of_truth "plugin_history"\ncontroller.default_mod_pack_id 7\n';
		return "";
	} };
	const linked = { ...desired, gatewayLinks: [["fact1", "fact2"], ["fact2", "fact3"]] };
	const out = { text: "", write(chunk) { this.text += chunk; } };
	const code = await main(["apply", "--cluster", "vm", "--desired", "d.json", "--yes"], { out, err: out, read: () => linked, run: async (_, fn) => fn(transport), modFile });
	assert.equal(code, 0, out.text);
	assert.deepEqual(state.calls.filter(call => call[1] === "set-gateway-links").map(call => call.slice(2)),
		[["link", "1", "2"], ["link", "2", "3"], ["unlink", "1", "3"]]);
	assert.deepEqual(state.links, [[1, 2], [2, 3]]);
	assert.match(out.text, /Configuration: converged/);
});

test("restart-only controller fields restart instances, empty values block, and colour settings stay structured", () => {
	const enabled = () => { const live = liveWith(); live.packDetails[7].mods.FluidMustFlow.enabled = true; return live; };
	const policy = planChanges({ ...desired, controller: { "surface_export.platform_source_of_truth": "save_game" } }, enabled(), { modFile });
	assert.deepEqual(policy.restart, ["fact1"], "the platform source of truth applies only after a restart");
	const empty = planChanges({ ...desired, instances: { fact1: { "surface_export.planets": "" } } }, enabled(), { modFile });
	assert.match(empty.errors.join("\n"), /fact1 surface_export\.planets: an empty value cannot be set through clusterioctl/);
	const colour = { r: 1, g: 0.5, b: 0, a: 1 };
	const live = enabled();
	live.packDetails[7].settings.startup.tint = { ...colour };
	const same = planChanges({ ...desired, modPack: { ...desired.modPack, settings: { ...desired.modPack.settings, startup: { ...desired.modPack.settings.startup, tint: colour } } } }, live, { modFile });
	assert.deepEqual(same.actions, [], "an equal colour object is not re-applied forever");
	live.packDetails[7].settings.startup.tint = { r: 0, g: 0, b: 0, a: 1 };
	const changed = planChanges({ ...desired, modPack: { ...desired.modPack, settings: { startup: { ...desired.modPack.settings.startup, tint: colour } } } }, live, { modFile });
	assert.ok(changed.actions[0].argv.join(" ").includes(`--color-setting startup tint ${JSON.stringify(colour)}`));
});

test("server destinations in a desired file are refused", () => {
	const live = () => {
		const state = liveWith({ instanceIds: { fact1: 11, fact2: 22 } });
		state.packDetails[7].mods.FluidMustFlow.enabled = true;
		return state;
	};
	const named = planChanges({ ...structuredClone(desired), serverDestinations: { fact1: "Forge" } }, live(), { modFile });
	assert.match(named.errors.join("; "), /serverDestinations is no longer supported; remove it from the desired state/);
	assert.equal(named.actions.some(action => action.argv.includes("surfexp-gateway-instances")), false);
	const raw = structuredClone(desired);
	raw.modPack.settings.startup["surfexp-gateway-instances"] = "11=Forge";
	assert.match(planChanges(raw, live(), { modFile }).errors.join("; "), /no longer has the surfexp-gateway-instances setting/);
	const stale = live();
	stale.packDetails[7].settings.startup["surfexp-gateway-instances"] = "fact1=Forge";
	assert.deepEqual(planChanges(structuredClone(desired), stale, { modFile }).errors, [],
		"a value left on the live pack by an older mod is ignored, not a reason to block the plan");
});

test("the removed gateway layout setting and controller gateway mode are refused, and neither is set", () => {
	const live = () => {
		const state = liveWith();
		state.packDetails[7].mods.FluidMustFlow.enabled = true;
		return state;
	};
	const layout = structuredClone(desired);
	layout.modPack.settings.startup["surfexp-gateway-layout"] = "one_gate";
	const layoutPlan = planChanges(layout, live(), { modFile });
	assert.match(layoutPlan.errors.join("; "), /the gateway mod no longer has the surfexp-gateway-layout setting: there is one gateway layout/);
	const mode = planChanges({ ...structuredClone(desired), controller: { "surface_export.gateway_mode": "one_gate" } }, live(), { modFile });
	assert.match(mode.errors.join("; "), /surface_export\.gateway_mode is no longer a controller setting/);
	assert.equal(mode.actions.some(action => action.argv.includes("surface_export.gateway_mode")), false);
	const invite = planChanges({ ...structuredClone(desired), controller: { "surface_export.discord_invite": "https://discord.gg/example" } }, live(), { modFile });
	assert.match(invite.errors.join("; "), /surface_export\.discord_invite is no longer a controller setting/);
	assert.equal(invite.actions.some(action => action.argv.includes("surface_export.discord_invite")), false);
	const jobs = planChanges({ ...structuredClone(desired), instances: { fact1: { "surface_export.max_concurrent_jobs": 2 } } }, live(), { modFile });
	assert.match(jobs.errors.join("; "), /surface_export\.max_concurrent_jobs is no longer an instance setting/);
	assert.equal(jobs.actions.some(action => action.argv.includes("surface_export.max_concurrent_jobs")), false);
	const kept = planChanges({ ...structuredClone(desired), instances: { fact1: { "surface_export.max_export_cache_size": 5 } } }, live(), { modFile });
	assert.match(kept.errors.join("; "), /surface_export\.max_export_cache_size is no longer an instance setting/);
	assert.equal(kept.actions.some(action => action.argv.includes("surface_export.max_export_cache_size")), false);
	const codec = planChanges({ ...structuredClone(desired), instances: { fact1: { "surface_export.sectioned_codec": true } } }, live(), { modFile });
	assert.match(codec.errors.join("; "), /surface_export\.sectioned_codec is no longer an instance setting/);
	assert.equal(codec.actions.some(action => action.argv.includes("surface_export.sectioned_codec")), false);
	const stale = live();
	stale.packDetails[7].settings.startup["surfexp-gateway-layout"] = "multi";
	stale.controller["surface_export.gateway_mode"] = "multi";
	stale.controller["surface_export.discord_invite"] = "https://discord.gg/example";
	assert.deepEqual(planChanges(structuredClone(desired), stale, { modFile }).errors, [],
		"values left on the live cluster by an older version are ignored, not a reason to block the plan");
});

test("a server named by instanceId is renamed first and read by id; a name on another id or an invalid id is refused", () => {
	const rows = [{ name: "fact1", id: "42", status: "running" }, { name: "fact2", id: "43", status: "stopped" }];
	assert.deepEqual(matchInstance("Delta", 42, rows), { row: rows[0], rename: { from: "fact1", id: 42 } });
	assert.deepEqual(matchInstance("fact2", undefined, rows), { row: rows[1] });
	assert.deepEqual(matchInstance("fact2", 43, rows), { row: rows[1] });
	assert.match(matchInstance("fact2", 42, rows).error, /exists with id 43, not the desired instanceId 42/);
	assert.match(matchInstance("Delta", 7, rows).error, /no instance is named Delta or has id 7/);
	assert.match(matchInstance("Delta", "42", rows).error, /must be a positive integer/);
	assert.match(matchInstance("Delta", undefined, rows).error, /instance Delta does not exist on the cluster/);
	const calls = [];
	const transport = { ctl: (...args) => {
		calls.push(args);
		if (args[0] === "instance" && args[1] === "list") return "name | id | status\n---\nfact1 | 42 | running\n";
		if (args[0] === "instance" && args[2] === "list") return "surface_export.debug_mode true\nfactorio.mod_pack_id 7\n";
		if (args[0] === "mod-pack" && args[1] === "list") return "id | name\n---\n7 | Space Age 2.1.20 - Test\n";
		if (args[0] === "mod-pack" && args[1] === "show") return SHOW.replace("(disabled) FluidMustFlow", "FluidMustFlow");
		if (args[0] === "mod" && args[1] === "list") return "name | version\n---\nsurfexp_gateways | 0.6.12\nFluidMustFlow | 1.5.0\n";
		if (args[0] === "mod" && args[1] === "show") return `sha1: ${hashes[args[2]]}\n`;
		if (args[0] === "controller") return 'surface_export.platform_source_of_truth "plugin_history"\ncontroller.default_mod_pack_id 7\n';
		return "";
	} };
	const renamed = { ...desired, instances: { Delta: { instanceId: 42, "surface_export.debug_mode": false } } };
	const live = readLive(transport, renamed);
	assert.deepEqual(live.renames, { Delta: { from: "fact1", id: 42 } });
	assert.deepEqual(live.matchErrors, {});
	assert.ok(calls.some(call => call[0] === "instance" && call[2] === "list" && call[3] === "42"), "the config is read through the id before the rename");
	const result = planChanges(renamed, live, { modFile });
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.actions.map(action => action.argv), [
		["instance", "config", "set", "42", "instance.name", "Delta"],
		["instance", "config", "set", "Delta", "surface_export.debug_mode", "false"],
	]);
	assert.deepEqual(result.restart, ["Delta"], "a rename alone needs no restart; the field change does");
});

test("two desired servers claiming one id, or a name held by another id, block the plan", () => {
	const twins = { ...desired, instances: { Delta: { instanceId: 42 }, Sigma: { instanceId: 42 } } };
	const result = planChanges(twins, liveWith({ instances: { Delta: {}, Sigma: {} }, renames: {} }), { modFile });
	assert.match(result.errors.join("\n"), /instances Delta and Sigma both claim instanceId 42/);
	const held = planChanges({ ...desired, instances: { fact1: { instanceId: 99 } } },
		liveWith({ instances: {}, matchErrors: { fact1: "instance fact1 exists with id 42, not the desired instanceId 99; fix the desired state or rename that instance deliberately" } }), { modFile });
	assert.deepEqual(held.errors, ["instance fact1 exists with id 42, not the desired instanceId 99; fix the desired state or rename that instance deliberately"]);
	const absent = planChanges(desired, liveWith({ instances: {} }), { modFile });
	assert.deepEqual(absent.errors, ["instance fact1 does not exist on the cluster"]);
	const invalid = planChanges({ ...desired, instances: { fact1: { instanceId: "42" } } },
		liveWith({ instances: {}, matchErrors: { fact1: "instance fact1: instanceId must be a positive integer, not \"42\"" } }), { modFile });
	assert.deepEqual(invalid.errors, ["instance fact1: instanceId must be a positive integer, not \"42\""], "an invalid id is one error, not also a missing server");
	const collision = planChanges({ ...desired, instances: { Delta: { instanceId: 42 }, fact1: {} } },
		liveWith({ instances: { Delta: { "factorio.mod_pack_id": 7 }, fact1: { "factorio.mod_pack_id": 7 } }, renames: { Delta: { from: "fact1", id: 42 } } }), { modFile });
	assert.match(collision.errors.join("\n"), /renaming fact1 \(id 42\) would remove the server that the desired entry fact1 configures/);
	assert.ok(!collision.actions.some(action => action.argv[4] === "instance.name"), "no rename is planned over a desired entry");
	assert.match(matchInstance("Delta", 42, [{ name: "fact1", status: "running" }]).error, /carries no ids/);
});

test("apply runs the rename before the server's other changes and the re-plan finds it by its new name", async () => {
	const state = { name: "fact1", debug: true, calls: [] };
	const transport = { ctl: (...args) => {
		state.calls.push(args);
		if (args[0] === "instance" && args[1] === "list") return `name | id | status\n---\n${state.name} | 42 | running\n`;
		if (args[0] === "instance" && args[2] === "list") return `surface_export.debug_mode ${state.debug}\nfactorio.mod_pack_id 7\n`;
		if (args[0] === "instance" && args[2] === "set" && args[4] === "instance.name") { assert.equal(args[3], "42"); state.name = args[5]; return ""; }
		if (args[0] === "instance" && args[2] === "set") { assert.equal(args[3], state.name, "later actions address the server by its current name"); state.debug = args[5] === "true"; return ""; }
		if (args[0] === "mod-pack" && args[1] === "list") return "id | name\n---\n7 | Space Age 2.1.20 - Test\n";
		if (args[0] === "mod-pack" && args[1] === "show") return SHOW.replace("(disabled) FluidMustFlow", "FluidMustFlow");
		if (args[0] === "mod" && args[1] === "list") return "name | version\n---\nsurfexp_gateways | 0.6.12\nFluidMustFlow | 1.5.0\n";
		if (args[0] === "mod" && args[1] === "show") return `sha1: ${hashes[args[2]]}\n`;
		if (args[0] === "controller") return 'surface_export.platform_source_of_truth "plugin_history"\ncontroller.default_mod_pack_id 7\n';
		return "";
	} };
	const renamed = { ...desired, instances: { Delta: { instanceId: 42, "surface_export.debug_mode": false } } };
	const out = { text: "", write(chunk) { this.text += chunk; } };
	const code = await main(["apply", "--cluster", "vm", "--desired", "d.json", "--yes"], { out, err: out, read: () => renamed, run: async (_, fn) => fn(transport), modFile });
	assert.equal(code, 4, out.text);
	const sets = state.calls.filter(call => call[2] === "set").map(call => call.slice(3));
	assert.deepEqual(sets, [["42", "instance.name", "Delta"], ["Delta", "surface_export.debug_mode", "false"]]);
	assert.equal(state.name, "Delta");
	assert.match(out.text, /Configuration: converged/);
	assert.match(out.text, /RESTART REQUIRED for Delta/);
});
