import test from "node:test";
import assert from "node:assert/strict";
import { EXIT_FLAGGED, gameLua, keptSettings, listedPlanets, main, parseArgs, planetSettings, policyDifferences, readDirectory, summarize } from "../../tools/surface-export/planet-directory.mjs";

function sink() { const parts = []; return { write: text => parts.push(text), text: () => parts.join("") }; }

const PLANETS = ["aquilo", "fulgora", "gleba", "nauvis", "vulcanus"].map(name => ({ name, hidden: false, unlocked: true, researched: name === "nauvis" ? undefined : true }));
const SECRET = "hunter2-server-password";

function config(fields) {
	return [`instance.name "${fields.name}"`, `factorio.game_password "${SECRET}"`, "surface_export.load_plugin " + (fields.load ?? "true"),
		`surface_export.planets "${fields.planets ?? ""}"`, `surface_export.default_planet "${fields.default ?? "nauvis"}"`,
		`surface_export.disabled_planets "${fields.disabled ?? ""}"`].join("\n");
}

function game(policy, overrides = {}) {
	return { success: true, tick: 10, version: "0.13.0", players: 1, gateway_unlocked: true, planets: PLANETS, policy,
		directory: [{ instance_name: "Other", instance_id: 2, online: true, planets: ["vulcanus"], has_planets: true }], ...overrides };
}

function fakeRun({ list, configs, games }) {
	return async (_cluster, fn) => fn({
		ctl: (...args) => {
			if (args[0] === "instance" && args[1] === "list") return list;
			if (args[0] === "instance" && args[1] === "config" && args[2] === "list") {
				const text = configs[args[3]];
				if (text instanceof Error) throw text;
				return text;
			}
			throw new Error(`unexpected ctl ${args.join(" ")}`);
		},
		lua: (instance, body) => {
			assert.equal(body, gameLua());
			const reply = games[instance];
			if (reply instanceof Error) throw reply;
			return reply;
		},
	});
}

const LIST = "name | id | status\n---\nHome | 1 | running\nOther | 2 | running\n";
const GOOD = {
	list: LIST,
	configs: { 1: config({ name: "Home", planets: "nauvis, gleba" }), 2: config({ name: "Other", planets: "vulcanus,fulgora,aquilo" }) },
	games: {
		Home: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"], instance_name: "Home" }),
		Other: game({ default_planet: "vulcanus", disabled: ["gleba", "nauvis"], instance_name: "Other" }),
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

test("planet settings follow the controller: trimmed, deduplicated, planets wins, otherwise the default", () => {
	assert.deepEqual(planetSettings(" vulcanus , fulgora,vulcanus", "nauvis", "gleba"), { defaultPlanet: "vulcanus", disabledPlanets: [], enabledPlanets: ["vulcanus", "fulgora"] });
	assert.deepEqual(planetSettings("", " vulcanus ", " gleba, ,aquilo ,, "), { defaultPlanet: "vulcanus", disabledPlanets: ["gleba", "aquilo"], enabledPlanets: [] });
	assert.deepEqual(planetSettings(undefined, undefined, undefined), { defaultPlanet: "nauvis", disabledPlanets: [], enabledPlanets: [] });
	assert.deepEqual(listedPlanets(planetSettings("", "gleba", "nauvis")), ["gleba"]);
	assert.deepEqual(listedPlanets(planetSettings("gleba, aquilo", "nauvis", "")), ["gleba", "aquilo"]);
});

test("only the planet settings of an instance configuration are kept", () => {
	const kept = keptSettings({ "instance.name": "A", "factorio.game_password": SECRET, "surface_export.planets": "nauvis", "surface_export.batch_size": 5 });
	assert.deepEqual(kept, { "instance.name": "A", "surface_export.planets": "nauvis" });
});

test("the game Lua is one line without comments", () => {
	const body = gameLua();
	assert.ok(!body.includes("\n"));
	assert.ok(!body.includes("--"));
	assert.ok(Buffer.byteLength(body) < 3700);
});

test("a consistent cluster exits 0 and its JSON carries no other settings", async () => {
	const result = await runMain(["--json"], GOOD);
	assert.equal(result.code, 0, result.out);
	assert.ok(!result.out.includes(SECRET), "a server password must never reach the output");
	const report = JSON.parse(result.out);
	assert.deepEqual(report.summary.planets.map(planet => [planet.name, planet.listedBy, planet.flag]), [
		["aquilo", ["Other"], null], ["fulgora", ["Other"], null], ["gleba", ["Home"], null], ["nauvis", ["Home"], null], ["vulcanus", ["Other"], null]]);
	const home = report.instances[0].game;
	assert.equal(home.planets.find(planet => planet.name === "nauvis").research, "no technology");
	assert.equal(home.planets.find(planet => planet.name === "gleba").research, "researched");
	assert.deepEqual(home.directory, [{ instanceName: "Other", instanceId: 2, online: true, planets: ["vulcanus"] }]);
});

test("a planet listed by no server or by several is flagged and exits 3", async () => {
	const fake = { ...GOOD, configs: { 1: config({ name: "Home", planets: "nauvis,vulcanus" }), 2: config({ name: "Other", planets: "vulcanus,fulgora" }) },
		games: {
			Home: game({ default_planet: "nauvis", disabled: ["aquilo", "fulgora", "gleba"], instance_name: "Home" }),
			Other: game({ default_planet: "vulcanus", disabled: ["aquilo", "gleba", "nauvis"], instance_name: "Other" }),
		} };
	const result = await runMain([], fake);
	assert.equal(result.code, EXIT_FLAGGED);
	assert.match(result.out, /vulcanus: Home, Other {2}FLAG: listed by more than one server/);
	assert.match(result.out, /aquilo: - {2}FLAG: listed by no server/);
	assert.doesNotMatch(result.out, /FLAG: (Home|Other):/, "both games applied their configuration");
});

test("a configuration edited but not restarted is flagged against the applied policy", () => {
	const settings = planetSettings("nauvis,gleba", "nauvis", "");
	const planets = PLANETS.map(planet => ({ ...planet, hidden: false }));
	const stale = { name: "Home", settings, game: { planets, policy: { defaultPlanet: "nauvis", disabled: ["aquilo", "fulgora", "gleba", "vulcanus"], instanceName: "Home" } } };
	assert.deepEqual(policyDifferences(stale), ["unavailable planets differ from the configuration (unavailable in the game but not configured: gleba)"]);
	const moved = { name: "Home", settings: planetSettings("vulcanus", "nauvis", ""), game: { planets, policy: { defaultPlanet: "nauvis", disabled: ["aquilo", "fulgora", "gleba", "vulcanus"], instanceName: "Home" } } };
	const differences = policyDifferences(moved);
	assert.match(differences[0], /default planet is vulcanus in the configuration but nauvis in the game/);
	assert.match(differences[1], /configured but available in the game: nauvis; unavailable in the game but not configured: vulcanus/);
	const legacy = { name: "Home", settings: planetSettings("", "nauvis", "gleba"), game: { planets, policy: { defaultPlanet: "nauvis", disabled: ["gleba"], instanceName: "Home" } } };
	assert.deepEqual(policyDifferences(legacy), [], "with planets empty the disabled list is compared as configured");
	assert.deepEqual(policyDifferences({ name: "Home", settings, game: { planets, policy: null } }), ["its game applied no planet policy"]);
	const hidden = [...planets, { name: "maraxsis-trench", hidden: true }];
	assert.deepEqual(policyDifferences({ name: "Home", settings, game: { planets: hidden, policy: { defaultPlanet: "nauvis", disabled: ["aquilo", "fulgora", "vulcanus"], instanceName: "Home" } } }), [],
		"a hidden planet is not expected in the unavailable set");
	assert.deepEqual(policyDifferences({ name: "Home", settings: planetSettings("nauvis,moon", "", ""), game: { planets, policy: { defaultPlanet: "nauvis", disabled: ["aquilo", "fulgora", "gleba", "vulcanus"], instanceName: "Home" } } }),
		["configured planets not installed in the game: moon"]);
	const summary = summarize([stale, { name: "Off", settings: planetSettings("gleba", "", ""), loadPlugin: false }]);
	assert.equal(summary.flagged, true);
	assert.deepEqual(summary.servers, [{ name: "Home", differences: policyDifferences(stale) }]);
});

test("a server whose plugin is not loaded lists no planet", () => {
	const summary = summarize([
		{ name: "A", settings: planetSettings("nauvis", "", ""), loadPlugin: true },
		{ name: "B", settings: planetSettings("nauvis", "", ""), loadPlugin: false },
	]);
	assert.deepEqual(summary.planets, [{ name: "nauvis", listedBy: ["A"], flag: null }]);
});

test("a stopped instance, a failing game and an unreadable configuration exit 1 with the reason", async () => {
	const stopped = await runMain([], { ...GOOD, list: "name | id | status\nHome | 1 | running\nOther | 2 | stopped\n" });
	assert.equal(stopped.code, 1);
	assert.match(stopped.out, /Other \(stopped\)\n {2}configured: .*\n {2}game: UNAVAILABLE \(instance stopped\)/);
	assert.match(stopped.out, /PROBLEM: Other: instance stopped; its game was not read/);
	const failing = await runMain(["--json"], { ...GOOD, games: { ...GOOD.games, Other: { success: false, error: "attempt to index nil" }, Home: new Error("rcon timeout") } });
	assert.equal(failing.code, 1);
	assert.deepEqual(JSON.parse(failing.out).problems, ["Home: game query failed: rcon timeout", "Other: game query failed: attempt to index nil"]);
	const unreadable = await runMain([], { ...GOOD, configs: { ...GOOD.configs, 2: new Error("permission denied") } });
	assert.equal(unreadable.code, 1);
	assert.match(unreadable.out, /PROBLEM: Other: configuration unreadable: permission denied/);
});

test("an empty instance list is a failure, not an empty success", async () => {
	const result = await runMain([], { list: "", configs: {}, games: {} });
	assert.equal(result.code, 1);
	assert.match(result.out, /PROBLEM: the controller listed no instances/);
});

test("a Gateway directory distinguishes no directory, an empty one and a target without planets", async () => {
	const games = { ...GOOD.games,
		Home: game(GOOD.games.Home.policy, { directory: [{ instance_name: "Other", instance_id: 2, online: false, has_planets: false }] }),
		Other: game(GOOD.games.Other.policy, { directory: undefined }) };
	const result = await runMain([], { ...GOOD, games });
	assert.match(result.out, /Gateway -> Other \(2\) OFFLINE: no planets field/);
	assert.match(result.out, /Gateway directory: none received/);
	const empty = await runMain([], { ...GOOD, games: { ...GOOD.games, Home: game(GOOD.games.Home.policy, { directory: {} }) } });
	assert.match(empty.out, /Gateway directory: empty/);
});
