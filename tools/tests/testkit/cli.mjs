#!/usr/bin/env node
// requires: a subcommand and its arguments. Probe needs Docker, the Gallery engine cache and the host image. Client needs Docker and the testkit client image's requirements.
// produces: the subcommand's report on stdout; probe answers Lua questions from a disposable copy of a save; coverage status counts what is left on the ledger; coverage mark and unmark write coverage-triage.json; exit 0 on a pass, 1 on a failed question, 2 on a usage error or an unknown API name
// does not: contact a running cluster or prove that a transfer keeps a property
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { lookup, formatLookup } from "./api-oracle.mjs";

const [, , command, ...rest] = process.argv;
const flag = name => rest.includes(name);
const valueOf = name => { const i = rest.indexOf(name); return i === -1 ? null : rest[i + 1]; };

function fail(message, code = 2) { console.error(message); process.exit(code); }

async function cmdProbe() {
	const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
		offline: { type: "boolean" }, save: { type: "string" }, wait: { type: "string", default: "0" },
	} });
	const wait = Number(values.wait);
	if (!values.offline || !positionals.length || !(wait >= 0 && wait <= 60)) {
		fail("usage: probe --offline [--save <file.zip>] [--wait <seconds between questions>] <lua or file.lua> [...]\n"
			+ "  e.g. probe --offline \"return game.tick\"");
	}
	const { ask } = await import("../../../tests/lab-gallery/reference-save.mjs");
	if (values.save) console.log("Loaded with the base game, Space Age and surfexp_gateways only. Factorio removed anything from other mods.");
	const answers = await ask(positionals.map(q => q.endsWith(".lua") ? readFileSync(q, "utf8") : q), { save: values.save, wait });
	for (const a of answers) {
		console.log("tick " + a.tick + (a.ok ? " " : " FAILED ") + (a.value === undefined ? "(nothing returned)" : JSON.stringify(a.value, null, 2)));
	}
	process.exit(answers.length === positionals.length && answers.every(a => a.ok) ? 0 : 1);
}

async function cmdApi() {
	const query = rest[0];
	if (!query) fail("usage: api <Class[.member]>   e.g. api LuaEntity.driver_is_gunner");
	const result = lookup(query);
	if (flag("--json")) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		console.log(formatLookup(result));
	}
	process.exit(result.ok ? 0 : 2);
}

async function cmdCoverage() {
	if (rest[0] === "ui") {
		const { startTriageUi } = await import("./coverage-ui.mjs");
		const classes = valueOf("--class")?.split(",").map(s => s.trim());
		await startTriageUi({ classes, offline: flag("--offline"), port: Number(valueOf("--port") ?? 3199) });
		return new Promise(() => {});
	}
	if (rest[0] === "mark" || rest[0] === "unmark") {
		const verb = rest[0];
		const target = /^(\w+)\.(\w+)$/.exec(rest[1] || "");
		if (!target) {
			fail(verb === "mark"
				? "usage: coverage mark <Class.attribute> <track|derived|ignore|defer> \"<reason>\""
				: "usage: coverage unmark <Class.attribute>");
		}
		const { markTriage, unmarkTriage } = await import("./coverage.mjs");
		const result = verb === "mark"
			? markTriage({ class: target[1], attribute: target[2], disposition: rest[2], reason: rest[3] })
			: unmarkTriage({ class: target[1], attribute: target[2] });
		console.log(result.message);
		return;
	}
	if (rest[0] === "status") {
		if (rest.length > 1) fail("usage: coverage status");
		const { arrivalDifferences, coverageOffline } = await import("./coverage.mjs");
		const { remaining } = await import("./coverage-text.mjs");
		const { acceptedRuns, galleryEvidence } = await import("./property-evidence.mjs");
		const { loadIndex } = await import("./api-oracle.mjs");
		const { latestRun } = await import("../../shared/verification-run.mjs");
		const { sourceIdentity } = await import("../../shared/verification-evidence.mjs");
		const { REPO_ROOT } = await import("../../shared/seeded-instances.mjs");
		const { join } = await import("node:path");
		const artifacts = join(REPO_ROOT, "ci-artifacts");
		const runs = existsSync(artifacts) ? acceptedRuns(artifacts) : undefined;
		if (!runs) {
			console.log(remaining(coverageOffline()).join("\n") + "\nNo files have passed every Gallery check on this computer.");
			return;
		}
		// Today's rulings against the last files that passed, named so nobody reads it as today's files.
		const { gallery: arrivals, negative: refusals, reference } = runs;
		const gallery = galleryEvidence(loadIndex().application_version, { artifacts, current: reference.source });
		let lines = remaining(coverageOffline({ gallery }), arrivalDifferences(join(artifacts, reference.directory)).members);
		const older = [gallery.control, gallery.fault].find(e => e.verification === "unknown" && !e.reason.startsWith("Could not"));
		if (older) {
			const kept = lines.filter(line => !line.endsWith(" — unknown"));
			lines = [...kept, (lines.length - kept.length) + " are unknown. These runs passed against older expectations (" + older.reason.split(/:?\n/)[0] + ")"];
		}
		console.log(lines.join("\n"));
		const full = reference.full && [arrivals, refusals].every(r => r.directory === reference.directory);
		console.log((full ? "Evidence " + reference.directory : "Not a full run, so lint, unit and Lua tests may not have run on these files. Arrivals " +
			arrivals.directory + ", refusals " + refusals.directory + ", name tags and differences " + reference.directory) + ", started " + reference.started +
			(sourceIdentity(REPO_ROOT).sourceSha256 === reference.source.sourceSha256 ? ". The files match this checkout." : ". The files have changed since."));
		const newest = [...["gallery", "negative", "reference"].map(kind => latestRun(artifacts, r => r.checks.some(c => c.name === kind))),
			latestRun(artifacts, r => r.full && r.source.sourceSha256 === reference.source.sourceSha256)];
		for (const line of new Set(newest.filter(r => r && r.status !== "passed").map(r => "Another run, " + r.directory + ", did not pass (" + r.status + ")."))) {
			console.log(line);
		}
		return;
	}
	const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
		class: { type: "string" }, md: { type: "string" }, json: { type: "string" },
	} });
	if (positionals.length) fail("usage: coverage [--class A,B] [--md <path>] [--json <path>]");
	const { coverageOffline } = await import("./coverage.mjs");
	const { renderChecklist, summarize } = await import("./coverage-text.mjs");
	const report = coverageOffline({ classes: values.class?.split(",").map(s => s.trim()) });
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { dirname, join } = await import("node:path");
	const mdPath = values.md ?? join(tmpdir(), "testkit-coverage-checklist.md");
	mkdirSync(dirname(mdPath), { recursive: true });
	writeFileSync(mdPath, renderChecklist(report));
	if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2));
	console.log(summarize(report));
	console.log(`checklist: ${mdPath}${values.json ? `\njson: ${values.json}` : ""}`);
}

async function cmdClient() {
	const { clientCommand } = await import("./client.mjs");
	return clientCommand(rest);
}

const COMMANDS = { probe: cmdProbe, api: cmdApi, coverage: cmdCoverage, client: cmdClient };
if (!COMMANDS[command]) {
	fail(`usage: node tools/tests/testkit/cli.mjs <${Object.keys(COMMANDS).join("|")}> [...]`);
}
COMMANDS[command]().catch(error => fail(`testkit ${command} failed: ${error.message}`, 2));
