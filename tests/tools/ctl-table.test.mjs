import assert from "node:assert/strict";
import test from "node:test";
import { findTable, parseTable, requireColumns } from "../../tools/shared/ctl-table.mjs";
import { parseInstanceList } from "../../tools/shared/cluster-instances.mjs";
import { parseSaveList } from "../../tools/clusterio/ci-verify-seeded-boot.mjs";
import { parseTable as reconcileParseTable } from "../../tools/clusterio/reconcile.mjs";

const INSTANCE_LIST = [
	"name    | id         | assignedHost | gamePort | status  | factorioVersion | startedAtMs   | updatedAtMs   | excludeFromStartAll | isTemplate | templateId | modPackId",
	"----------------------------------------------------------------------------------------------------------------------------------------------------------------------",
	"Dev One | 1782368304 | 1048510158   | 34100    | running | 2.1.25          | 1795843476876 | 1795844143163 | false               | false      |            |          ",
	"Dev Two | 469330732  | 844052236    | 34200    | stopped | 2.1.25          | 1795843482212 | 1795844146938 | false               | false      |            |          ",
].join("\n");

const HOST_LIST = [
	"version | name             | id         | connected | remoteAddress     | publicAddress | tokenValidAfter | updatedAtMs   | isDeleted",
	"-------------------------------------------------------------------------------------------------------------------------------------",
	"2.1.2   | clusterio-host-1 | 1048510158 | true      | ::ffff:172.18.0.3 | localhost     | 1795843329      | 1795844143154 | false    ",
	"2.1.2   | clusterio-host-2 | 844052236  | true      | ::ffff:172.18.0.4 | localhost     | 1795843329      | 1795844146934 | false    ",
].join("\r\n");

const SAVE_LIST = [
	"instanceId | type | name                   | size    | loaded | loadByDefault | updatedAtMs   | isDeleted | mtime                 ",
	"-------------------------------------------------------------------------------------------------------------------------------",
	"1782368304 | file | lab-gallery-source.zip | 2445057 | false  | false         | 1795843436740 | false     | 11/28/2026, 5:23:50 AM",
	"1782368304 | file | pretest-gallery.zip    | 2407846 | true   | false         | 1795843476875 | false     | 11/28/2026, 5:24:35 AM",
	"1782368304 | file | _autosave5.zip         | 1988120 | false  | false         | 1795882961157 | false     | 11/28/2026, 4:22:41 PM",
].join("\n");

test("rows of the Clusterio 2.1.2 instance, host and save tables are keyed by their header", () => {
	const instances = parseTable(INSTANCE_LIST);
	assert.deepEqual(instances.map(row => [row.name, row.id, row.assignedHost, row.gamePort, row.status]), [
		["Dev One", "1782368304", "1048510158", "34100", "running"],
		["Dev Two", "469330732", "844052236", "34200", "stopped"],
	]);
	assert.equal(instances[0].modPackId, "");
	assert.deepEqual(parseTable(HOST_LIST).map(row => [row.name, row.id, row.connected]), [
		["clusterio-host-1", "1048510158", "true"], ["clusterio-host-2", "844052236", "true"],
	]);
	const saves = parseTable(SAVE_LIST);
	assert.deepEqual(saves.filter(row => row.loaded === "true").map(row => row.name), ["pretest-gallery.zip"]);
	assert.equal(saves[0].mtime, "11/28/2026, 5:23:50 AM");
});

test("a named column selects the header row, so a preceding line with a bar is not taken for it", () => {
	const noisy = `(node:7) warning: a | b\n${SAVE_LIST}\nCommand ran successfully`;
	assert.deepEqual(findTable(noisy, ["name", "loaded"]).columns.slice(0, 3), ["instanceId", "type", "name"]);
	assert.equal(parseTable(noisy, ["name", "loaded"]).length, 3);
	assert.deepEqual(findTable(noisy).columns, ["(node:7) warning: a", "b"]);
});

test("a column is matched as a whole cell, never as part of another header", () => {
	assert.equal(findTable(SAVE_LIST, ["Id"]), undefined);
	assert.equal(findTable(SAVE_LIST, ["load"]), undefined);
	assert.deepEqual(parseTable(SAVE_LIST, ["status"]), []);
});

test("output without the required header row is an error carrying it, rows alone are not a table, and blank output is an empty list", () => {
	assert.throws(() => requireColumns("Error: not connected", ["name", "id"], "instance list"),
		/clusterioctl instance list has no name\/id header row; raw output: Error: not connected/);
	assert.deepEqual(requireColumns("", ["name"], "instance list"), []);
	assert.deepEqual(requireColumns("\r\n  \n", ["name", "id"], "instance list"), []);
	assert.throws(() => requireColumns("Dev One | 1 | 1 | 34100 | stopped", ["name", "status"], "instance list"), /no name\/status header row/);
	assert.deepEqual(requireColumns(HOST_LIST.split("\r\n")[0], ["name", "id"], "host list"), []);
});

test("a short row reads its missing cells as empty and an empty table has no rows", () => {
	assert.deepEqual(parseTable("name | id | status\n-----|----|-------\nDev One | 7"), [{ name: "Dev One", id: "7", status: "" }]);
	assert.deepEqual(parseTable(""), []);
	assert.equal(findTable("no table here"), undefined);
});

test("the instance, save and reconcile readers share this parser's rows", () => {
	assert.deepEqual(parseInstanceList(INSTANCE_LIST), parseTable(INSTANCE_LIST));
	assert.deepEqual(parseInstanceList(HOST_LIST), []);
	assert.deepEqual(parseSaveList(SAVE_LIST), { loaded: ["pretest-gallery.zip"] });
	assert.match(parseSaveList("Error: instance does not exist").error, /no 'name'\/'loaded' header row/);
	assert.equal(reconcileParseTable, parseTable);
});
