"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	appliedLinkKeys, pendingLinkChanges, stageLinkEdits,
} = require("../dist/node/shared/gateway-links");

const isMock = id => id < 0;

test("staging a link in either direction records one unordered edit", () => {
	const once = stageLinkEdits(new Map(), [[5, 2]], true, isMock);
	assert.deepEqual([...once], [["2|5", true]]);
	const again = stageLinkEdits(once, [[2, 5]], true, isMock);
	assert.deepEqual([...again], [["2|5", true]]);
	assert.notEqual(again, once);
	assert.deepEqual([...once], [["2|5", true]]);
});

test("staging skips a server paired with itself and a real server paired with a mock one", () => {
	const edits = stageLinkEdits(new Map(), [[4, 4], [4, -1], [-1, 4], [-2, -1], [4, 9]], true, isMock);
	assert.deepEqual([...edits].sort(), [["-2|-1", true], ["4|9", true]]);
});

test("a later edit of the same pair replaces the earlier one", () => {
	const linked = stageLinkEdits(new Map(), [[1, 2]], true, isMock);
	const unlinked = stageLinkEdits(linked, [[2, 1]], false, isMock);
	assert.deepEqual([...unlinked], [["1|2", false]]);
});

test("staged edits apply over the saved links", () => {
	const saved = ["1|2", "2|3"];
	const edits = new Map([["1|2", false], ["3|4", true], ["2|3", true]]);
	assert.deepEqual(appliedLinkKeys(saved, edits), ["2|3", "3|4"]);
	assert.deepEqual(appliedLinkKeys(saved, new Map()), ["1|2", "2|3"]);
	assert.deepEqual(appliedLinkKeys([], new Map([["1|2", false]])), []);
});

test("only edits that change a saved link are pending, and mock pairs are never saved", () => {
	const saved = ["1|2", "2|3"];
	const edits = new Map([["1|2", true], ["2|3", false], ["3|4", true], ["4|5", false], ["-2|-1", true]]);
	assert.deepEqual(pendingLinkChanges(saved, edits, isMock), { link: [[3, 4]], unlink: [[2, 3]] });
	assert.deepEqual(pendingLinkChanges(saved, new Map([["1|2", true]]), isMock), { link: [], unlink: [] });
});
