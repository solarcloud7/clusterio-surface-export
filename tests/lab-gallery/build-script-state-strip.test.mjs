import assert from "node:assert/strict";
import test from "node:test";
import { loadGalleryManifest } from "./manifest.mjs";
import { FIXTURE_ID, ROLES, STRIP, buildLua, differences, expectedReads, readLua, stripArea, stripFixture, surveyLua } from "./build-script-state-strip.mjs";

const repoRoot = new URL("../../", import.meta.url);
const fixture = () => stripFixture(loadGalleryManifest(repoRoot));

test("every strip entity declares disabled_by_script and disabled_by_control_behavior, not active alone", () => {
	const expected = expectedReads(fixture());
	const entities = Object.keys(ROLES).filter(name => !ROLES[name].source).sort();
	assert.deepEqual(Object.keys(expected).sort(), entities);
	for (const name of entities) {
		assert.equal(expected[name].disabled_by_script, ROLES[name].script === true, `${name} disabled_by_script`);
		assert.equal(typeof expected[name].disabled_by_control_behavior, "boolean", `${name} disabled_by_control_behavior`);
		if (expected[name].disabled_by_control_behavior) assert.equal(ROLES[name].circuit, true, `${name} is not wired`);
	}
	const stopped = entities.filter(name => expected[name].active === false);
	assert.ok(stopped.some(name => expected[name].disabled_by_script) && stopped.some(name => expected[name].disabled_by_control_behavior),
		"the strip must hold entities that read active false for different reasons");
	for (const name of entities.filter(candidate => ROLES[candidate].circuit && !expected[candidate].disabled_by_control_behavior)) {
		assert.equal(typeof expected[name].status, "number", `${name} reads like an unwired entity unless its status is declared`);
	}
	const members = new Set(entities.flatMap(name => Object.keys(expected[name])));
	for (const member of members) assert.ok(readLua(fixture()).includes(`${member}=e.${member}`), `the builder does not read ${member}`);
});

test("the build chunk places each anchor once and applies its role", () => {
	const strip = fixture();
	const lua = buildLua(strip);
	assert.ok(!lua.includes("\n"), "the chunk is sent as one command line");
	for (const anchor of strip.anchors) {
		assert.equal(lua.split(`mk('${anchor.entity}',${anchor.x},${anchor.y})`).length - 1, 1, anchor.name);
	}
	const count = text => lua.split(text).length - 1;
	assert.equal(count("e.disabled_by_script=true"), Object.values(ROLES).filter(role => role.script).length);
	assert.equal(count(") wire(e) end"), Object.values(ROLES).filter(role => role.circuit).length);
	assert.equal(count("e.insert("), 1);
	assert.ok(lua.includes("REFUSED: the strip area already holds entities"));
	assert.ok(lua.includes("display_panel_text=\"LAW: \\n" + strip.testCard.law.replace(/"/g, "\\\"") + "\\n\\nACTION: \\n"),
		"the card keeps its line breaks as escapes");
	for (const anchor of strip.anchors) assert.ok(readLua(strip).includes(`out['${anchor.name}']`), anchor.name);
});

test("an offset moves the area, every anchor and the card, and the default builds the strip itself", () => {
	const strip = fixture();
	const offset = { x: 40, y: 3 };
	const moved = buildLua(strip, offset);
	assert.deepEqual(stripArea(), STRIP);
	assert.deepEqual(stripArea(offset), { left: STRIP.left + 40, top: STRIP.top + 3, right: STRIP.right + 40, bottom: STRIP.bottom + 3 });
	assert.equal(buildLua(strip), buildLua(strip, { x: 0, y: 0 }));
	assert.equal(readLua(strip), readLua(strip, { x: 0, y: 0 }));
	for (const anchor of strip.anchors) {
		assert.equal(moved.split(`mk('${anchor.entity}',${anchor.x + 40},${anchor.y + 3})`).length - 1, 1, anchor.name);
		assert.equal(moved.split(`mk('${anchor.entity}',${anchor.x},${anchor.y})`).length - 1, 0, `${anchor.name} is also built on the strip`);
		assert.ok(readLua(strip, offset).includes(`area={{${anchor.x + 40 - 0.6},${anchor.y + 3 - 0.6}},{${anchor.x + 40 + 0.6},${anchor.y + 3 + 0.6}}}`), anchor.name);
	}
	assert.ok(moved.includes(`local area={{${STRIP.left + 40},${STRIP.top + 3}},{${STRIP.right + 41},${STRIP.bottom + 4}}}`));
	assert.ok(moved.includes(`for x=${STRIP.left + 40},${STRIP.right + 40} do for y=${STRIP.top + 3},${STRIP.bottom + 3} do`));
	assert.ok(moved.includes("mk('display-panel',165.5,-20.5)"));
	assert.ok(surveyLua(strip, offset).includes(`for x=${STRIP.left + 40},${STRIP.right + 40} do for y=${STRIP.top + 3},${STRIP.bottom + 3} do`));
	assert.ok(readLua(strip).includes("unit_number=e.unit_number"));
});

test("a manifest whose anchors differ from the strip roles is refused", () => {
	const missing = loadGalleryManifest(repoRoot);
	const entry = missing.fixtures.find(candidate => candidate.id === FIXTURE_ID);
	entry.anchors = entry.anchors.filter(anchor => anchor.name !== "turret-circuit");
	assert.throws(() => stripFixture(missing), /do not match the strip roles/);
	const outside = loadGalleryManifest(repoRoot);
	outside.fixtures.find(candidate => candidate.id === FIXTURE_ID).anchors[0].x = STRIP.right + 5;
	assert.throws(() => stripFixture(outside), /outside the strip/);
	const absent = loadGalleryManifest(repoRoot);
	absent.fixtures = absent.fixtures.filter(candidate => candidate.id !== FIXTURE_ID);
	assert.throws(() => stripFixture(absent), /is not in the manifest/);
});

test("differences name the anchor and the member, and an absent entity differs", () => {
	const strip = fixture();
	const reads = Object.fromEntries(Object.entries(expectedReads(strip)).map(([name, members]) => [name, { ...members }]));
	assert.deepEqual(differences(strip, reads), []);
	reads["turret-circuit"].disabled_by_script = true;
	assert.deepEqual(differences(strip, reads), ["turret-circuit.disabled_by_script=true expected false"]);
	reads["turret-circuit"] = false;
	assert.equal(differences(strip, reads).length, Object.keys(expectedReads(strip)["turret-circuit"]).length);
	assert.equal(differences(strip, undefined).length, Object.values(expectedReads(strip)).reduce((sum, members) => sum + Object.keys(members).length, 0));
});
