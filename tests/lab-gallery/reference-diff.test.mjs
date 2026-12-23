import assert from "node:assert/strict";
import test from "node:test";
import { apiMember, decode, differences, differingMembers } from "./reference-diff.mjs";
import { groupDrift } from "./reference-history.mjs";

test("a lost tag stays visible across runs, and a removed or unreadable observation is never a fix", () => {
	const tag = ["value", "wall"], gone = ["nil"], error = ["unknown", "bad read"];
	const a = new Map(Object.entries({ wall: tag, loader: tag, retained: tag, unreadable: error, timer: ["value", 2] }));
	const b = new Map(Object.entries({ wall: gone, loader: gone, retained: tag, unreadable: error, timer: ["value", 3] }));
	const earlier = { moved: new Set(["timer"]), start: new Set(["wall"]) };
	const rows = [];
	differences(a, b, row => rows.push(row), true);
	const prior = ["loader", "retained", "unreadable", "removed", "timer"].map(path =>
		({ path, before: tag, after: gone, status: "changed" }));
	const result = groupDrift(rows, prior, a, b, earlier);
	assert.deepEqual(result.new, ["wall"]);
	assert.deepEqual(result.recurring, ["loader", "timer"]);
	assert.deepEqual(result.differentValues, ["timer"]);
	assert.deepEqual(result.alsoMovedWithoutTransfer, ["timer"]);
	assert.deepEqual(result.differentAtStart, ["wall"]);
	assert.deepEqual(result.newlyUnreadable, ["unreadable"]);
	assert.deepEqual(result.missingEvidence, ["removed"]);
	assert.deepEqual(result.noLongerObserved, ["retained"]);
	const first = groupDrift(rows, undefined, a, b, earlier);
	assert.deepEqual(first.unpaired, ["loader", "timer", "wall"]);
	assert.deepEqual(first.new, []);
});

function compare(left, right) {
	const changes = [];
	const counts = differences(new Map(Object.entries(left)), new Map(Object.entries(right)), row => changes.push(row));
	return { changes, counts };
}

test("An unreadable inventory leaves its slots unknown, while an empty inventory exposes their loss", () => {
	const chest = { inventory: ["table", 1], "inventory[1]": ["value", "iron-plate"] };
	const failure = { inventory: ["unknown", "inventory invalid"] };
	for (const { counts } of [compare(chest, failure), compare(failure, chest)]) {
		assert.deepEqual(counts, { equal: 0, changed: 0, added: 0, missing: 0, unknown: 2 });
	}
	const repeated = compare(failure, failure);
	assert.equal(repeated.counts.unknown, 1);
	assert.equal(repeated.counts.equal, 0);
	const empty = compare(chest, { inventory: ["table", 0] });
	assert.equal(empty.counts.missing, 1);
	assert.equal(empty.changes[1].path, "inventory[1]");
});

test("A newly encountered property needs no entry in a decision list to expose drift", () => {
	const before = { "tags.enabled": ["value", false], "tags.offset": ["value", 0], "tags.empty": ["nil"] };
	const after = { "tags.enabled": ["nil"], "tags.offset": ["value", false], "tags.extra": ["value", 0] };
	const { changes } = compare(before, after);
	assert.deepEqual(changes.map(row => [row.path, row.status]), [
		["tags.enabled", "changed"], ["tags.offset", "changed"], ["tags.empty", "missing"], ["tags.extra", "added"],
	]);
});

test("Every difference shares a ledger key with its ruling, and a ruling never removes a difference", () => {
	const chest = 'entity["chest@1.5,2.5"]', slot = chest + ".get_inventory[1].slot[2]", extra = 'entity["trail@9,9"]';
	const before = new Map(Object.entries({
		entity: ["table", 1], [chest + ".object_name"]: ["value", "LuaEntity"], [chest + ".backer_name"]: ["value", "A"],
		[slot + ".object_name"]: ["value", "LuaItemStack"], [slot + ".ammo"]: ["value", 7],
	}));
	const after = new Map([...before, ["entity", ["table", 2]], [chest + ".backer_name", ["value", "B"]], [slot + ".ammo", ["unknown", "failed"]],
		[extra, ["reference", "9"]], [extra + ".object_name", ["value", "LuaEntity"]], [extra + ".health", ["value", 1]]]);
	const changes = [];
	differences(before, after, row => changes.push({ ...row, member: apiMember(row.path, before, after) }));
	const listed = rulings => differingMembers(changes, rulings).map(m => [m.member, m.rows.length, m.ruling]);
	assert.deepEqual(listed(), [["entity", 2, null], ["LuaEntity.backer_name", 1, null], ["LuaItemStack.ammo", 1, null]]);
	assert.deepEqual(listed(new Map([["LuaEntity.backer_name", { disposition: "ignore" }]])),
		[["entity", 2, null], ["LuaEntity.backer_name", 1, "ignore"], ["LuaItemStack.ammo", 1, null]]);
});

test("A spoiled item counts once by its new name, and a lost count or quality beside it stays visible", () => {
	const slot = 'entity["chest@1.5,2.5"].get_inventory[1].slot[2]', fresh = ["value", "bacteria"], ore = ["value", "ore"];
	const row = (name, before, after, status = "changed") => ({ path: slot + name, status, before, after, member: "LuaItemStack" + name.replace(".item", "") });
	const rest = [row(".spoil_percent", ["value", 0.8], ["value", 0]), row(".item.ammo", ["unknown", "Item is not ammo."], null, "unknown")];
	const listed = changes => differingMembers(changes).map(m => m.member);
	assert.deepEqual(listed([row(".name", fresh, ore), ...rest]), ["LuaItemStack.name"]);
	assert.deepEqual(listed([row(".name", fresh, ore), ...rest, row(".count", ["value", 5], ["value", 4]), row(".quality", ["reference", "rare"], ["unknown", "failed"], "unknown")]),
		["LuaItemStack.name", "LuaItemStack.count", "LuaItemStack.quality"]);
	assert.deepEqual(listed([row(".name", fresh, ["nil"]), ...rest]), ["LuaItemStack.name", "LuaItemStack.spoil_percent", "LuaItemStack.ammo"]);
	assert.deepEqual(listed([{ ...row(".name", fresh, ore), member: "LuaEntity.name" }, ...rest]), ["LuaEntity.name", "LuaItemStack.spoil_percent", "LuaItemStack.ammo"]);
});

test("The observation wire distinguishes adjacent doubles at completion and preserves large integers", () => {
	const hi = 2 ** 27 - 1;
	const lo = 2 ** 26 - 1;
	assert.equal(decode([hi, lo, 53]), Number.MAX_SAFE_INTEGER);
	assert.equal(decode([-hi, lo, 53]), -Number.MAX_SAFE_INTEGER);
	const below = decode([hi, lo, 0]);
	assert.equal(below, 1 - 2 ** -53);
	assert.equal(decode([hi, lo - 1, 0]), 1 - 2 ** -52);
	assert.equal(compare({ progress: ["value", below] }, { progress: ["value", 1] }).counts.changed, 1);
	assert.throws(() => decode(2 ** 53));
	assert.throws(() => decode([hi, lo + 1, 0]));
});
