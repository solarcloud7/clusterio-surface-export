import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSource } from "../../docker/seed-data/external_plugins/surface_export/scripts/lint-pcall-logging.mjs";

const dropped = lua => checkSource(lua).dropped.length;

const good = {
	"logs the error": "local ok, err = pcall(f) if not ok then log('x: ' .. tostring(err)) end",
	"logs a second reason too": "local ok, made = pcall(f) if ok and made then use(made) else log(ok and 'nothing' or tostring(made)) end",
	"returns the error": "local ok, err = pcall(f) if not ok then return nil, err end return true",
	"returns both values": "return pcall(f)",
	"raises the error after a cleanup": "local ok, result = pcall(f) clean() if not ok then error(result, 0) end return result",
	"keeps the error in a table": "local ok, err = pcall(f) if not ok then failures[#failures + 1] = {what = 'x', why = err} end",
	"hands both values on": "assert(pcall(f))",
	"stores the error": "job.ok, job.error = pcall(f)",
	"reports after the working case has returned": "local ok, err = pcall(f) if ok then return err end log(tostring(err))",
	"tries again and reports the second error": "local ok, err = pcall(f) if not ok then ok, err = pcall(g, err) end if not ok then log(err) end",
	"reports from an inner function": "local ok, err = pcall(f) if not ok then warn(function() log(err) end) end",
	"is far away from its report": "local ok, err = pcall(f)\n" + "step()\n".repeat(80) + "if not ok then log(err) end",
	"is set in one branch and reported after it": "local ok, made if a then ok, made = pcall(f) else ok, made = pcall(g) end if not ok then log(made) end",
	"is not a catch": "Util.pcall_warn('x', f)",
};
const bad = {
	"no names at all": "pcall(f)",
	"only the outcome": "local ok = pcall(f) if not ok then log('failed') end",
	"only the outcome in a condition": "if not pcall(f) then log('failed') end",
	"one line that returns a default": "local ok, value = pcall(function() return e.active end) if not ok or not value then return {} end return value",
	"one line that skips a machine": "for _, e in pairs(all) do local ok, on = pcall(read, e) if not ok or on == nil then goto continue end use(on) ::continue:: end",
	"a log line without the error": "local ok, err = pcall(f) if not ok then log('failed') end",
	"a log line about something else": "local ok, bound = pcall(f) if ok and bound then for _, x in pairs(t) do log(x) end else wait() end",
	"an error that is only compared": "local ok, err = pcall(f) if not ok and err ~= nil then failed = true end",
	"an error that is only asked for its type": "local ok, err = pcall(f) if not ok and type(err) == 'table' then failed = true end",
	"a default instead of the error": "local ok, value = pcall(f) return ok and value or nil",
	"a failure that is only counted": "local ok, value = pcall(f) if not ok then failed = failed + 1 end use(value)",
	"the error of a later call": "local ok, err = pcall(f) ok, err = pcall(g) if not ok then log(err) end",
	"another variable of the same name": "local ok, err = pcall(f) do local err = 'x' log(err) end",
	"a call inside another function": "local function read() local ok, value = pcall(f) return ok and value end",
};

for (const [what, lua] of Object.entries(good)) test("accepted: " + what, () => assert.equal(dropped(lua), 0));
for (const [what, lua] of Object.entries(bad)) test("refused: " + what, () => assert.equal(dropped(lua), 1));

test("a mark covers only its own call, and is counted", () => {
	const expected = checkSource("-- intentional probe; only inserters have a hand.\nlocal ok, v = pcall(f)\nlocal ok2, w = pcall(g)\n");
	assert.deepEqual(expected.marked.map(m => m.line), [2]);
	assert.deepEqual(expected.dropped, [3]);
	const long = "-- intentional probe; an odd player state can refuse this,\n-- and then the player counts as absent.\nlocal ok = pcall(f)";
	assert.equal(checkSource(long).marked.length, 1);
	assert.equal(checkSource("pcall(f) -- intentional probe; an old save lacks it.").marked.length, 1);
	assert.equal(checkSource("-- an unrelated note\npcall(f)").marked.length, 0);
});

test("a mark needs a call and a whole reason", () => {
	const problems = lua => checkSource(lua).problems.map(p => p.line);
	assert.deepEqual(problems("-- intentional probe; only inserters have a hand.\npcall(f)"), []);
	assert.deepEqual(problems("-- intentional probe; failure expected, no log\npcall(f)"), [1], "no reason");
	assert.deepEqual(problems("step()\n-- intentional probe; an odd player state can refuse this,\npcall(f)"), [2], "half a sentence");
	assert.deepEqual(problems("-- intentional probe; only inserters have a hand.\nstep()\npcall(f)"), [1], "no call below it");
});
