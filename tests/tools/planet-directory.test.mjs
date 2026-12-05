import test from "node:test";
import assert from "node:assert/strict";
import * as sharedPlanets from "../../docker/seed-data/external_plugins/surface_export/shared/planets.ts";
import { ONE_GATE_NAME } from "../../docker/seed-data/external_plugins/surface_export/shared/dto.ts";
import { EXIT_FLAGGED, GATEWAY_HUB, NO_DIRECTORY, configuredPlanets, gameLua, gatewayLabel, keptSettings, main, normalizeGame, parseArgs, parseConfigReply, parseDirectory, policyDifferences, readDirectory, retiredPlanetSettings, summarize } from "../../tools/surface-export/planet-directory.mjs";

function sink() { const parts = []; return { write: text => parts.push(text), text: () => parts.join("") }; }

const PLANETS = ["aquilo", "fulgora", "gleba", "nauvis", "vulcanus"].map(name => ({ name, hidden: false }));
const OTHER = { id: 202, name: "Other", online: true };
const SECRET = "hunter2-server-password";

function config(fields) {
	return JSON.stringify({ "instance.name": fields.name, "instance.id": fields.id, "factorio.game_password": SECRET,
		"surface_export.load_plugin": fields.load ?? true, "surface_export.planets": fields.planets ?? "",
		"surface_export.default_planet": fields.default ?? "nauvis", "surface_export.disabled_planets": fields.disabled ?? "",
		"instance.inherited_fields": {} });
}

function grouped(servers) {
	const targets = new Map();
	for (const [planet, list] of Object.entries(servers)) {
		for (const server of list) {
			if (!targets.has(server.id)) targets.set(server.id, { id: server.id, name: server.name, online: server.online, planets: [] });
			targets.get(server.id).planets.push(planet);
		}
	}
	return [...targets.values()];
}

function appliedOf(policy, planets) {
	const others = planets.filter(planet => !planet.hidden && planet.name !== policy.default_planet && !(policy.disabled ?? []).includes(planet.name)).map(planet => planet.name).sort();
	return [policy.default_planet, ...others];
}

function directory(policy, { servers = { vulcanus: [OTHER] }, present = true, planets = PLANETS, targets } = {}) {
	const applied = policy ? { applied_planets: appliedOf(policy, planets),
		...(policy.requested === null ? {} : { requested_planets: policy.requested ?? appliedOf(policy, planets) }) } : {};
	return JSON.stringify({ force: "player", policy_applied: policy !== null, ...(policy?.instance_name ? { instance_name: policy.instance_name } : {}), ...applied, directory_present: present,
		...(targets === null ? {} : { gateway_targets: present ? targets ?? grouped(servers) : [] }), planets: planets.map(planet => {
		const here = !(policy?.disabled ?? []).includes(planet.name);
		const others = present ? servers[planet.name] ?? [] : [];
		const routed = !here && others.length === 1 && others[0].online;
		return { planet: planet.name, hidden: planet.hidden === true, here, unlocked: here, default: policy?.default_planet === planet.name, other_servers: others,
			status: here ? "here" : routed ? "routed" : others.length ? "waiting" : "nowhere",
			...(routed ? { target: others[0].name } : here ? {} : { reason: others.length ? `${others[0].name} is offline` : "no server has this planet" }) };
	}) });
}

const RESEARCH = Object.fromEntries(["aquilo", "fulgora", "gleba", "vulcanus"].map(name => [name, [{ name: `planet-discovery-${name}`, researched: true }]]));

function game(policy, overrides = {}, shape = {}) {
	return { success: true, tick: 10, version: "0.13.0", players: 1, gateway_installed: true, gateway_unlocked: true, research: RESEARCH, prior: {},
		directory: directory(policy, shape), ...overrides };
}

function fakeRun({ list, configs, games, calls = [] }) {
	return async (_cluster, fn) => fn({
		ctl: (...args) => {
			calls.push(["ctl", ...args]);
			if (args[0] === "instance" && args[1] === "list") return list;
			if (args[0] === "instance" && args[1] === "config" && args[2] === "list") {
				assert.deepEqual(args.slice(4), ["--output", "json"]);
				const text = configs[args[3]];
				if (text instanceof Error) throw text;
				return text;
			}
			throw new Error(`unexpected ctl ${args.join(" ")}`);
		},
		lua: () => { throw new Error("a game must be addressed by id through luaById"); },
		luaById: (address, body) => {
			calls.push(["lua", address]);
			assert.equal(body, gameLua());
			const reply = games[address];
			if (reply instanceof Error) throw reply;
			return reply;
		},
	});
}

const LIST = "name | id | status\n---\nHome | 101 | running\nOther | 202 | running\n";
const GOOD = {
	list: LIST,
	configs: { 101: config({ name: "Home", id: 101, planets: "nauvis, gleba" }), 202: config({ name: "Other", id: 202, planets: "vulcanus,fulgora,aquilo" }) },
	games: {
		101: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"], instance_name: "Home", requested: ["nauvis", "gleba"] }, {},
			{ targets: [{ ...OTHER, planets: ["vulcanus", "aquilo", "fulgora"] }] }),
		202: game({ default_planet: "vulcanus", disabled: ["gleba", "nauvis"], instance_name: "Other", requested: ["vulcanus", "fulgora", "aquilo"] }, {},
			{ servers: { gleba: [{ id: 101, name: "Home", online: true }], nauvis: [{ id: 101, name: "Home", online: true }] },
				targets: [{ id: 101, name: "Home", online: true, planets: ["nauvis", "gleba"] }] }),
	},
};

async function runMain(argv, fake) {
	const out = sink(), err = sink();
	const code = await main(argv, { out, err, read: cluster => readDirectory(cluster, { run: fakeRun(fake) }), write: () => {} });
	return { code, out: out.text(), err: err.text() };
}

test("planet-directory arguments: defaults, values and refusals", () => {
	assert.deepEqual(parseArgs([]), { cluster: "dev", json: false, out: null, help: false });
	assert.deepEqual(parseArgs(["--cluster=vm", "--json", "--out", "p.json"]), { cluster: "vm", json: true, out: "p.json", help: false });
	assert.throws(() => parseArgs(["--cluster"]), /--cluster needs a value/);
	assert.throws(() => parseArgs(["--instance", "x"]), /unsupported argument/);
	assert.throws(() => parseArgs(["--out", "a", "--out", "b"]), /more than once/);
});

test("the planet setting parser, the retired-setting check and the hub name come from the plugin's own shared sources", () => {
	assert.equal(configuredPlanets, sharedPlanets.configuredPlanets, "no copy of the plugin's parser to drift");
	assert.equal(retiredPlanetSettings, sharedPlanets.retiredPlanetSettings, "the tool flags exactly what stops a startup");
	assert.equal(GATEWAY_HUB, ONE_GATE_NAME);
	assert.deepEqual(configuredPlanets(" vulcanus , fulgora,vulcanus"), ["vulcanus", "fulgora"]);
	assert.equal(retiredPlanetSettings({ "surface_export.default_planet": "nauvis", "surface_export.disabled_planets": "" }), null);
	assert.match(retiredPlanetSettings({ "surface_export.default_planet": "gleba" }), /were removed/);
});

test("a configuration reply keeps only the planet settings and must name its instance", () => {
	assert.deepEqual(parseConfigReply(config({ name: "A", id: 7, planets: "nauvis" }), "7"),
		{ "instance.name": "A", "surface_export.load_plugin": true, "surface_export.planets": "nauvis", "surface_export.default_planet": "nauvis", "surface_export.disabled_planets": "" });
	assert.deepEqual(keptSettings({ "factorio.game_password": SECRET, "surface_export.batch_size": 5 }), {});
	assert.throws(() => parseConfigReply(""), /not a JSON configuration object/);
	assert.throws(() => parseConfigReply(`instance.name "A"\nsurface_export.planets "nauvis" (inherited)`), /not a JSON configuration object/);
	assert.throws(() => parseConfigReply(JSON.stringify({ "surface_export.planets": "nauvis" })), /has no instance\.name/);
	assert.throws(() => parseConfigReply(config({ name: "A", id: 8 }), "7"), /for instance id 8, not 7/);
	assert.throws(() => parseConfigReply(`{"instance.name": "A", "factorio.game_password": "${SECRET}"`), error => !error.message.includes(SECRET));
});

test("the game Lua is one line without comments, asks the module's planet directory, reads research facts and keeps Gateway installed and unlocked apart", () => {
	const body = gameLua();
	assert.ok(!body.includes("\n"));
	assert.ok(!body.includes("--"));
	assert.ok(Buffer.byteLength(body) < 3700);
	assert.match(body, /^if not remote\.interfaces\["surface_export"\] then return \{success = false, module_missing = true,/);
	assert.match(body, / end if not remote\.interfaces\["surface_export"\]\.get_planet_directory_json then return \{success = false, no_directory = true, error = "this build has no planet directory"\} end /);
	assert.match(body, /directory = remote\.call\("surface_export", "get_planet_directory_json"\)/);
	assert.doesNotMatch(body, /surface_export_config|targets|disabled|default_planet|is_disabled|game\.planets/, "availability and the Gateway targets are read from the module, not re-derived");
	assert.match(body, /for _, t in pairs\(f\.technologies\) do for _, e in pairs\(t\.prototype\.effects\) do if e\.type == "unlock-space-location" then/);
	assert.match(body, /list\[#list \+ 1\] = \{name = t\.name, researched = t\.researched\}/);
	assert.match(body, /for name, record in pairs\(pol\.previous\[f\.index\]\) do prior\[name\] = record\.unlocked == true end/);
	assert.match(body, /gateway_installed = prototypes\.space_location\["surfexp_gateway_hub"\] ~= nil\}/);
	assert.match(body, /if result\.gateway_installed then result\.gateway_unlocked = f\.is_space_location_unlocked\("surfexp_gateway_hub"\) end/);
	assert.doesNotMatch(body, /and [a-z.]*is_space_location_unlocked\([^)]*\) or nil/, "a locked Gateway must not read as not installed");
});

test("an installed but locked Gateway is shown as locked, not as missing", () => {
	assert.equal(gatewayLabel(normalizeGame(game(null, { gateway_installed: true, gateway_unlocked: false }))), "installed, LOCKED");
	assert.equal(gatewayLabel(normalizeGame(game(null, { gateway_installed: true, gateway_unlocked: true }))), "installed, unlocked");
	assert.equal(gatewayLabel(normalizeGame(game(null, { gateway_installed: false, gateway_unlocked: undefined }))), "not installed");
});

test("the directory reply is parsed strictly: a refusal, a non-JSON reply or a missing planet list is an error, never an empty list", () => {
	assert.deepEqual(parseDirectory(JSON.stringify({ planets: [] })).planets, []);
	assert.throws(() => parseDirectory(JSON.stringify({ error: "no force named player" })), /the planet directory refused: no force named player/);
	assert.throws(() => parseDirectory("{}"), /has no planet list/);
	assert.throws(() => parseDirectory(JSON.stringify({ planets: {} })), /has no planet list/);
	assert.throws(() => parseDirectory("null"), /has no planet list/);
	assert.throws(() => parseDirectory("nope"), /is not JSON/);
	assert.throws(() => parseDirectory(undefined), /is not a JSON string/);
	assert.throws(() => parseDirectory({ planets: [] }), /is not a JSON string/);
});

test("a game's planets, policy and Gateway targets come from its planet directory", () => {
	const home = normalizeGame(GOOD.games[101]);
	assert.equal(home.policyApplied, true);
	assert.equal(home.directoryPresent, true);
	assert.deepEqual(home.policy, { defaultPlanet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"], instanceName: "Home", applied: ["nauvis", "gleba"], requested: ["nauvis", "gleba"] });
	const emptyList = normalizeGame(game({ default_planet: "nauvis", disabled: [], requested: {} }));
	assert.deepEqual([emptyList.policy.applied, emptyList.policy.requested], [["nauvis", "aquilo", "fulgora", "gleba", "vulcanus"], []], "Lua's empty table is an empty requested list");
	const older = normalizeGame(game({ default_planet: "nauvis", disabled: [], requested: null }));
	assert.equal(older.policy.requested, null, "a policy from an older build has no requested list, which is not an empty one");
	assert.deepEqual(home.planets.find(planet => planet.name === "vulcanus"), { name: "vulcanus", hidden: false, here: false, unlocked: false, default: false,
		status: "routed", target: "Other", reason: null, otherServers: [OTHER], research: "researched",
		technologies: [{ name: "planet-discovery-vulcanus", researched: true }], priorUnlocked: null });
	assert.deepEqual(home.planets.find(planet => planet.name === "nauvis"), { name: "nauvis", hidden: false, here: true, unlocked: true, default: true,
		status: "here", target: null, reason: null, otherServers: [], research: "no technology", technologies: [], priorUnlocked: null });
	assert.deepEqual(home.directory, [{ instanceName: "Other", instanceId: 202, online: true, planets: ["vulcanus", "aquilo", "fulgora"] }]);
	assert.deepEqual(home.installedTargets, [{ instanceName: "Other", instanceId: 202, online: true, planets: ["vulcanus"] }]);
	const third = { id: 303, name: "Third", online: false };
	const shared = normalizeGame(game({ default_planet: "nauvis", disabled: ["fulgora", "vulcanus"] }, {}, { servers: { vulcanus: [OTHER], fulgora: [third, OTHER] },
		targets: [{ ...OTHER, planets: ["vulcanus", "fulgora", "moon"] }, { ...third, planets: ["fulgora"] }, { id: 404, name: "Bare", online: true }] }));
	assert.deepEqual(shared.directory, [{ instanceName: "Other", instanceId: 202, online: true, planets: ["vulcanus", "fulgora", "moon"] },
		{ instanceName: "Third", instanceId: 303, online: false, planets: ["fulgora"] }, { instanceName: "Bare", instanceId: 404, online: true, planets: null }],
		"targets are kept as received, including planets not installed here and a target without a planet list");
	assert.deepEqual(shared.installedTargets, [{ instanceName: "Third", instanceId: 303, online: false, planets: ["fulgora"] }, { instanceName: "Other", instanceId: 202, online: true, planets: ["fulgora", "vulcanus"] }]);
	const researching = normalizeGame(game(null, { research: { vulcanus: [{ name: "a", researched: false }, { name: "b", researched: true }], gleba: [{ name: "c", researched: false }] },
		prior: { vulcanus: true, gleba: false } }));
	const planet = name => researching.planets.find(entry => entry.name === name);
	assert.deepEqual([planet("vulcanus").research, planet("vulcanus").priorUnlocked], ["researched", true]);
	assert.deepEqual([planet("gleba").research, planet("gleba").technologies, planet("gleba").priorUnlocked], ["not researched", [{ name: "c", researched: false }], false]);
	assert.deepEqual([planet("aquilo").research, planet("aquilo").technologies, planet("aquilo").priorUnlocked], ["no technology", [], null]);
	assert.equal(normalizeGame(game(null, { research: [], prior: [] })).planets.every(entry => entry.research === "no technology" && entry.priorUnlocked === null), true,
		"an empty research or prior table encoded as an array means none");
	const bare = normalizeGame(game(null, {}, { present: false }));
	assert.equal(bare.policy, null);
	assert.equal(bare.directory, null);
	assert.equal(bare.installedTargets, null);
	assert.equal(normalizeGame(game({ default_planet: "nauvis", disabled: [] }, {}, { targets: null })).directory, null, "a build that does not report its targets has none listed");
	assert.ok(bare.planets.every(planet => planet.here), "without a policy every planet is here");
});

test("a consistent cluster exits 0, addresses games by id and carries no other settings", async () => {
	const calls = [];
	const out = sink();
	const code = await main(["--json"], { out, err: sink(), read: cluster => readDirectory(cluster, { run: fakeRun({ ...GOOD, calls }) }) });
	assert.equal(code, 0, out.text());
	assert.deepEqual(calls.filter(call => call[0] === "lua").map(call => call[1]), ["101", "202"]);
	assert.ok(!out.text().includes(SECRET), "a server password must never reach the output");
	const report = JSON.parse(out.text());
	assert.deepEqual(report.summary.planets.map(planet => [planet.name, planet.offeredBy, planet.flag]), [
		["aquilo", ["Other"], null], ["fulgora", ["Other"], null], ["gleba", ["Home"], null], ["nauvis", ["Home"], null], ["vulcanus", ["Other"], null]]);
	const home = report.instances[0].game;
	assert.equal(home.planets.find(planet => planet.name === "nauvis").status, "here");
	assert.equal(home.planets.find(planet => planet.name === "vulcanus").target, "Other");
	assert.deepEqual(home.directory, [{ instanceName: "Other", instanceId: 202, online: true, planets: ["vulcanus", "aquilo", "fulgora"] }]);
	assert.deepEqual(report.summary.servers, [], "each game received the list the other applied");
	const text = await runMain([], GOOD);
	assert.match(text.out, /\n {4}vulcanus: locked, unavailable here, routed to Other; other servers: Other \(202\); researched \(planet-discovery-vulcanus researched\)\n/);
	assert.match(text.out, /\n {4}nauvis: unlocked, here; no technology unlocks this planet\n/);
	assert.match(text.out, /\n {4}aquilo: locked, unavailable here, nowhere \(no server has this planet\); researched \(planet-discovery-aquilo researched\)\n/);
	assert.match(text.out, /\n {2}Gateway directory: 1 target\n {2}Gateway -> Other \(202\) online: vulcanus, aquilo, fulgora\n/);
	assert.match(text.out, /\n {2}applied policy: default nauvis, unavailable aquilo, fulgora, vulcanus; applied list nauvis, gleba from nauvis,gleba\n/);
	assert.match(text.out, /\n {2}configured: planets "nauvis, gleba" -> nauvis, gleba\n/);
});

test("instances sharing a name are each paired with their own configuration and game", async () => {
	const fake = { list: "name | id | status\nTwin | 101 | running\nTwin | 202 | running\n",
		configs: { 101: config({ name: "Twin", id: 101, planets: "nauvis" }), 202: config({ name: "Twin", id: 202, planets: "vulcanus" }) },
		games: { 101: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "gleba", "vulcanus"] }),
			202: game({ default_planet: "vulcanus", disabled: ["aquilo", "fulgora", "gleba", "nauvis"] }) } };
	const result = await runMain(["--json"], fake);
	const report = JSON.parse(result.out);
	assert.deepEqual(report.instances.map(entry => [entry.id, entry.configured, entry.game.policy.defaultPlanet]), [["101", ["nauvis"], "nauvis"], ["202", ["vulcanus"], "vulcanus"]]);
	assert.deepEqual(report.summary.servers, [], "neither instance is compared with the other's game");
	assert.deepEqual(report.summary.planets.find(planet => planet.name === "vulcanus").offeredBy, ["Twin (202)"]);
	assert.deepEqual(report.notes, ["instance name Twin is used by ids 101, 202"]);
});

test("a planet no server's game applied, or several did, is flagged and exits 3", async () => {
	const fake = { ...GOOD, configs: { 101: config({ name: "Home", id: 101, planets: "nauvis,vulcanus" }), 202: config({ name: "Other", id: 202, planets: "vulcanus,fulgora" }) },
		games: {
			101: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "gleba"], requested: ["nauvis", "vulcanus"] }, {}, { targets: null }),
			202: game({ default_planet: "vulcanus", disabled: ["aquilo", "gleba", "nauvis"], requested: ["vulcanus", "fulgora"] }, {}, { targets: null }),
		} };
	const result = await runMain([], fake);
	assert.equal(result.code, EXIT_FLAGGED);
	assert.match(result.out, /vulcanus: Home, Other {2}FLAG: offered by more than one server/);
	assert.match(result.out, /aquilo: - {2}FLAG: offered by no server/);
	assert.doesNotMatch(result.out, /FLAG: (Home|Other):/, "both games applied their configuration");
});

test("what a server offers is what its game applied, not its configuration", () => {
	const edited = { name: "Home", configured: ["gleba"], loadPlugin: true,
		game: normalizeGame(game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"], requested: ["nauvis", "gleba"] })) };
	assert.deepEqual(summarize([edited]).planets.map(planet => [planet.name, planet.offeredBy]),
		[["aquilo", []], ["fulgora", []], ["gleba", ["Home"]], ["nauvis", ["Home"]], ["vulcanus", []]]);
	const unconfigured = { name: "Open", configured: [], loadPlugin: true, game: normalizeGame(game({ default_planet: "nauvis", disabled: [], requested: [] })) };
	assert.deepEqual(summarize([unconfigured]).planets.map(planet => planet.offeredBy), [["Open"], ["Open"], ["Open"], ["Open"], ["Open"]],
		"an empty list offers every visible planet");
});

test("a configuration edited but not restarted is flagged against the list the game's policy was applied from", () => {
	const applied = policy => normalizeGame(game(policy));
	const policy = { default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"], requested: ["nauvis", "gleba"] };
	const current = { name: "Home", configured: ["nauvis", "gleba"], loadPlugin: true, game: applied(policy) };
	assert.deepEqual(policyDifferences(current), []);
	assert.deepEqual(policyDifferences({ ...current, configured: ["gleba", "nauvis"] }),
		["planets are gleba,nauvis in the configuration but nauvis,gleba in the game (edited but not restarted)"], "the order names the default");
	assert.deepEqual(policyDifferences({ ...current, configured: [] }), ["planets are empty in the configuration but nauvis,gleba in the game (edited but not restarted)"]);
	assert.deepEqual(policyDifferences({ ...current, configured: [], game: applied({ default_planet: "nauvis", disabled: [], requested: {} }) }), [],
		"an empty list applied from an empty list matches");
	assert.deepEqual(policyDifferences({ ...current, game: applied({ ...policy, requested: null }) }),
		["its game's policy was applied by an older build that recorded no planet list; restart it to compare"]);
	assert.deepEqual(policyDifferences({ ...current, game: applied({ ...policy, instance_name: "Away" }) }), ["the game's policy names instance Away"]);
	assert.deepEqual(policyDifferences({ ...current, game: applied({ ...policy, instance_name: "Home" }) }), []);
	assert.deepEqual(policyDifferences({ ...current, game: applied(null) }), ["its game applied no planet policy"]);
	assert.deepEqual(policyDifferences({ ...current, loadPlugin: false, game: applied(null) }), [], "no policy is expected while the plugin is not loaded");
	const hidden = normalizeGame(game(policy, {}, { planets: [...PLANETS, { name: "maraxsis-trench", hidden: true }] }));
	assert.deepEqual(policyDifferences({ ...current, game: hidden }), [], "a hidden planet changes nothing");
	assert.deepEqual(policyDifferences({ ...current, configured: ["nauvis", "moon"], game: applied({ ...policy, requested: ["nauvis", "moon"] }) }),
		["configured planets not installed in the game: moon"]);
	const retired = retiredPlanetSettings({ "surface_export.default_planet": "gleba" });
	assert.deepEqual(policyDifferences({ ...current, retired, game: null }), [retired], "a retired setting that stops startup is flagged without a game");
	const stale = { ...current, configured: ["nauvis"] };
	const summary = summarize([stale, { name: "Off", configured: ["gleba"], loadPlugin: false }]);
	assert.equal(summary.flagged, true);
	assert.deepEqual(summary.servers, [{ name: "Home", differences: policyDifferences(stale) }]);
});

test("the planets other games received for a server are compared with what its game applied", async () => {
	const received = planets => ({ ...GOOD, games: { ...GOOD.games,
		101: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"], instance_name: "Home", requested: ["nauvis", "gleba"] }, {},
			{ targets: [{ ...OTHER, planets }] }) } });
	const unreported = await runMain([], received([]));
	assert.equal(unreported.code, EXIT_FLAGGED);
	assert.match(unreported.out, /FLAG: Other: Home received no planets for it: it has not reported its planets since the controller started\n/);
	const stale = await runMain([], received(["vulcanus"]));
	assert.equal(stale.code, EXIT_FLAGGED);
	assert.match(stale.out, /FLAG: Other: Home received vulcanus for it, but its game applied vulcanus,aquilo,fulgora\n/);
	const reordered = await runMain(["--json"], received(["aquilo", "vulcanus", "fulgora"]));
	assert.deepEqual(JSON.parse(reordered.out).summary.servers, [{ name: "Other",
		differences: ["Home received aquilo,vulcanus,fulgora for it, but its game applied vulcanus,aquilo,fulgora"] }], "the default comes first, so order counts");
	const unlisted = await runMain([], { ...GOOD, games: { ...GOOD.games, 101: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"],
		instance_name: "Home", requested: ["nauvis", "gleba"] }, {}, { targets: [{ id: 202, name: "Other", online: true }] }) } });
	assert.equal(unlisted.code, 0, "a target without a planets field is from an older build and is not compared");
	const older = await runMain([], { ...GOOD, games: { ...GOOD.games, 202: game({ default_planet: "vulcanus", disabled: ["gleba", "nauvis"], instance_name: "Other",
		requested: ["vulcanus", "fulgora", "aquilo"] }, { directory: JSON.stringify({ ...JSON.parse(directory({ default_planet: "vulcanus", disabled: ["gleba", "nauvis"],
		instance_name: "Other", requested: ["vulcanus", "fulgora", "aquilo"] }, { targets: [{ id: 101, name: "Home", online: true, planets: ["nauvis", "gleba"] }] })), applied_planets: undefined }) }) } });
	assert.doesNotMatch(older.out, /FLAG: Other: Home received/, "a game that reports no applied list is not compared");
});

test("a server whose plugin is not loaded offers no planet", () => {
	const ran = normalizeGame(game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "gleba", "vulcanus"], requested: ["nauvis"] }));
	const summary = summarize([
		{ name: "A", configured: ["nauvis"], loadPlugin: true, game: ran },
		{ name: "B", configured: ["nauvis"], loadPlugin: false, game: ran },
	]);
	assert.deepEqual(summary.planets.find(planet => planet.name === "nauvis"), { name: "nauvis", offeredBy: ["A"], flag: null });
});

test("a stored retired setting that would stop startup is shown and flagged", async () => {
	const result = await runMain([], { ...GOOD, configs: { ...GOOD.configs, 101: config({ name: "Home", id: 101, default: "gleba", disabled: "nauvis" }) },
		games: { ...GOOD.games, 101: game({ default_planet: "gleba", disabled: ["nauvis"], instance_name: "Home", requested: null }) } });
	assert.equal(result.code, EXIT_FLAGGED);
	assert.match(result.out, /\n {2}configured: planets "" -> every planet, Nauvis the default\n {2}retired settings: surface_export\.default_planet \("gleba"\) and surface_export\.disabled_planets \("nauvis"\) were removed/);
	assert.match(result.out, /FLAG: Home: surface_export\.default_planet \("gleba"\)/);
});

test("a game without the module is unreadable while the plugin is loaded, and only noted while it is not", async () => {
	const missing = { success: false, module_missing: true, error: "the surface_export module is not loaded in this game" };
	const loaded = await runMain([], { ...GOOD, games: { ...GOOD.games, 202: missing } });
	assert.equal(loaded.code, 1);
	assert.match(loaded.out, /PROBLEM: Other \(202\): game query failed: the surface_export module is not loaded in this game/);
	const disabled = await runMain([], { ...GOOD, configs: { ...GOOD.configs, 202: config({ name: "Other", id: 202, planets: "vulcanus,fulgora,aquilo", load: false }) }, games: { ...GOOD.games, 202: missing } });
	assert.doesNotMatch(disabled.out, /PROBLEM/);
	assert.match(disabled.out, /game: UNAVAILABLE \(the surface_export module is not loaded, and surface_export.load_plugin is false\)/);
});

test("a build without the planet directory says so and exits 1 instead of reading as a game without planets", async () => {
	const old = { success: false, no_directory: true, error: NO_DIRECTORY };
	const result = await runMain(["--json"], { ...GOOD, games: { ...GOOD.games, 202: old } });
	assert.equal(result.code, 1);
	const report = JSON.parse(result.out);
	assert.deepEqual(report.problems, ["Other (202): this build has no planet directory"]);
	assert.equal(report.instances[1].game, null);
	assert.equal(report.instances[1].gameReason, "this build has no planet directory");
	const text = await runMain([], { ...GOOD, games: { ...GOOD.games, 202: old } });
	assert.match(text.out, /Other \(id 202, running\)\n {2}configured: .*\n {2}game: UNAVAILABLE \(this build has no planet directory\)\n/);
});

test("a refused or malformed directory reply is a problem, not an empty planet list", async () => {
	for (const [reply, reason] of [[JSON.stringify({ error: "no force named player" }), "the planet directory refused: no force named player"],
		["{}", "the planet directory reply has no planet list"], ["not json", "the planet directory reply is not JSON"], [undefined, "the planet directory reply is not a JSON string"]]) {
		const result = await runMain(["--json"], { ...GOOD, games: { ...GOOD.games, 202: game(null, { directory: reply }) } });
		assert.equal(result.code, 1, reason);
		const report = JSON.parse(result.out);
		assert.deepEqual(report.problems, [`Other (202): game query failed: ${reason}`]);
		assert.equal(report.instances[1].game, null);
	}
});

test("a stopped instance, a failing game and an unreadable configuration exit 1 with the reason", async () => {
	const stopped = await runMain([], { ...GOOD, list: "name | id | status\nHome | 101 | running\nOther | 202 | stopped\n" });
	assert.equal(stopped.code, 1);
	assert.match(stopped.out, /Other \(id 202, stopped\)\n {2}configured: .*\n {2}game: UNAVAILABLE \(instance stopped\)/);
	assert.match(stopped.out, /PROBLEM: Other \(202\): instance stopped; its game was not read/);
	const failing = await runMain(["--json"], { ...GOOD, games: { 202: { success: false, error: "attempt to index nil" }, 101: new Error("rcon timeout") } });
	assert.equal(failing.code, 1);
	assert.deepEqual(JSON.parse(failing.out).problems, ["Home (101): game query failed: rcon timeout", "Other (202): game query failed: attempt to index nil"]);
	const thrown = await runMain([], { ...GOOD, configs: { ...GOOD.configs, 202: new Error("permission denied") } });
	assert.equal(thrown.code, 1);
	assert.match(thrown.out, /PROBLEM: Other \(202\): configuration unreadable: permission denied/);
	for (const reply of ["", "{}", "instance.name \"Other\"\nsurface_export.planets \"vulcanus\" (inherited)"]) {
		const unparsed = await runMain([], { ...GOOD, configs: { ...GOOD.configs, 202: reply } });
		assert.equal(unparsed.code, 1, JSON.stringify(reply));
		assert.match(unparsed.out, /PROBLEM: Other \(202\): configuration unreadable/);
		assert.doesNotMatch(unparsed.out, /Other \(id 202, running\)\n {2}configured:/, "defaults are never shown as its configuration");
	}
});

test("an empty instance list is a failure, not an empty success", async () => {
	const result = await runMain([], { list: "", configs: {}, games: {} });
	assert.equal(result.code, 1);
	assert.match(result.out, /PROBLEM: the controller listed no instances/);
});

test("a Gateway directory distinguishes no directory, an empty one, a target without planets and an offline target", async () => {
	const games = { ...GOOD.games,
		101: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"] }, {},{ servers: { vulcanus: [{ ...OTHER, online: false }] } }),
		202: game({ default_planet: "vulcanus", disabled: ["gleba", "nauvis"] }, {}, { present: false }) };
	const result = await runMain([], { ...GOOD, games });
	assert.match(result.out, /Gateway -> Other \(202\) OFFLINE: vulcanus/);
	assert.match(result.out, /vulcanus: locked, unavailable here, waiting \(Other is offline\)/);
	assert.match(result.out, /Gateway directory: none received/);
	const empty = await runMain([], { ...GOOD, games: { ...GOOD.games, 101: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"] }, {}, { servers: {} }) } });
	assert.match(empty.out, /Gateway directory: empty/);
	const unlisted = await runMain([], { ...GOOD, games: { ...GOOD.games, 101: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"] }, {},
		{ servers: {}, targets: [{ id: 202, name: "Other", online: true }, { id: 303, name: "Third", online: true, planets: [] }, { id: 404, name: "Far", online: true, planets: ["moon"] }] }) } });
	assert.match(unlisted.out, /Gateway directory: 3 targets\n {2}Gateway -> Other \(202\) online: no planets field\n {2}Gateway -> Third \(303\) online: no planets\n {2}Gateway -> Far \(404\) online: moon\n/);
	const unreported = await runMain([], { ...GOOD, games: { ...GOOD.games, 101: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"] }, {}, { targets: null }) } });
	assert.match(unreported.out, /Gateway directory: received, but this build does not report its targets/);
});
