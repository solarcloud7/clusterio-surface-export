"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const scriptUrl = pathToFileURL(path.join(__dirname, "..", "scripts", "lint-catch-swallow.mjs")).href;

async function scan(source) {
	const { findCatchSwallows } = await import(scriptUrl);
	return findCatchSwallows(source, "fixture.ts");
}

test("catch-swallow guard flags fallback assignment with and without a binding", async () => {
	assert.equal((await scan("try { read(); } catch (err) { allLogs = []; }" )).length, 1);
	assert.equal((await scan("try { read(); } catch { allLogs = []; }" )).length, 1);
});

test("catch-swallow guard requires the caught binding to reach the sink", async () => {
	assert.equal((await scan("try { read(); } catch (err) { logger.error('failed'); }" )).length, 1);
	assert.equal((await scan("try { read(); } catch (err) { logger.error('failed', err); }" )).length, 0);
});

test("catch-swallow guard is not blinded by regex literals carrying quotes (the M1 desync class)", async () => {
	const source = `
		function jlit(value) { return JSON.stringify(value).replace(/'/g, "\\\\'"); }
		try { a(); } catch { fallback = []; }
	`;
	assert.equal((await scan(source)).length, 1);
	await assert.rejects(async () => scan('const broken = "unterminated\ntry { a(); } catch {}'),
		/maskNonCode desynced/);
});

test("catch-swallow guard flags empty promise .catch on its surfaces", async () => {
	assert.equal((await scan("fetchIt().catch(() => {});")).length, 1);
	assert.equal((await scan("fetchIt().catch(err => {});")).length, 1);
	assert.deepEqual(await scan("fetchIt().catch(err => console.error(err));"), []);
});

test("catch-swallow guard honors catch:allow only on the catch line or line above", async () => {
	const allowed = `
		try { a(); }
		// catch:allow owner-approved probe
		catch (err) { fallback = []; }
		try { b(); } catch (err) { fallback = []; } // catch:allow owner-approved probe
	`;
	assert.deepEqual(await scan(allowed), []);

	const tooFar = `
		// catch:allow too far away
		const marker = true;
		try { a(); } catch (err) { fallback = []; }
	`;
	assert.equal((await scan(tooFar)).length, 1);
});
