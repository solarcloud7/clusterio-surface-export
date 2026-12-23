#!/usr/bin/env node
// requires: a subcommand and its arguments. Check needs a Git checkout. Probe, inspect and log without --from-file, check --live and coverage --live need the running development cluster. Probe --offline needs Docker, the Gallery engine cache and the host image instead. Mutation --lua needs Docker and committed sources. Mutation --file needs Docker and a clean main working tree. Client needs Docker and the testkit client image's requirements.
// produces: the subcommand's report on stdout; probe --offline answers Lua questions from a disposable copy of a save; coverage status counts what is left on the ledger; exit 0 on a pass, 1 on a failed check, absent payload field or surviving mutant, 2 on a usage error or a query path that does not resolve; mutation --file rewrites the target file in the working tree for the run and restores it; live inspect and check --live remove and rewrite an export file in host script-output through the live game; coverage mark and unmark write coverage-triage.json
// does not: prove that a field present in an export payload survives restoration, show skipped anchor checks as passed (check without --live still exits 0 with them skipped), or choose between several matching debug dumps without --newest
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { testkit } from "./index.mjs";
import { probeProperty } from "./live-probe.mjs";
import { explainBlackBoxFile, formatExplanation } from "./blackbox-explain.mjs";
import * as logq from "./log-query.mjs";
import { formatMiss } from "./path-oracle.mjs";
import { lookup, formatLookup } from "./api-oracle.mjs";
import { mutationRun } from "./mutation-run.mjs";

const [, , command, ...rest] = process.argv;
const flag = name => rest.includes(name);
const valueOf = name => { const i = rest.indexOf(name); return i === -1 ? null : rest[i + 1]; };

function fail(message, code = 2) { console.error(message); process.exit(code); }

async function cmdCheck() {
	const { values } = parseArgs({ args: rest, options: {
		live: { type: "boolean" }, platform: { type: "string", multiple: true },
	} });
	if (values.platform && (!values.live || values.platform.length !== 1 || !values.platform[0].trim())) {
		fail("usage: check [--live [--platform <name>]]");
	}
	const staticResult = testkit.referentialIntegrity({ mode: "static" });
	console.log(testkit.formatFindings(staticResult));
	console.log(`  (static checks run: ${staticResult.checked.join(", ")})`);

	let anchorResult = null;
	if (values.live) {
		const platform = values.platform?.[0] ?? "lab-omnibus-state-v1";
		console.log(`\nlive anchor check against ${platform} ...`);
		const inspector = await testkit.exportInspect({ platform });
		anchorResult = testkit.referentialIntegrity({ mode: "anchors", inspector, platformName: platform });
		console.log(testkit.formatFindings(anchorResult));
		console.log(`  (${anchorResult.checkedAnchors} anchors checked)`);
	} else {
		console.log("\n(anchor checks SKIPPED — pass --live with a running cluster. Skipped is not passed.)");
	}

	const ok = staticResult.ok && (anchorResult === null || anchorResult.ok);
	process.exit(ok ? 0 : 1);
}

async function cmdInspect() {
	const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
		"from-file": { type: "string", multiple: true }, field: { type: "string", multiple: true },
	} });
	const files = values["from-file"] ?? [], fields = values.field ?? [];
	if (files.length + positionals.length !== 1 || !(files[0] ?? positionals[0]) || fields.length > 1) {
		fail("usage: inspect <platform> | --from-file <export.json> [--field name@x,y:dotted.path]");
	}
	const query = fields[0]?.match(/^([^@]+)@(-?[\d.]+),(-?[\d.]+):([^\s.]+(?:\.[^\s.]+)*)$/);
	if (fields.length && (!query || !Number.isFinite(Number(query[2])) || !Number.isFinite(Number(query[3])))) {
		fail("--field must look like storage-tank@10.5,14.5:specific_data.fluidboxes");
	}
	const inspector = files.length ? testkit.inspectPayloadFile(files[0]) : await testkit.exportInspect({ platform: positionals[0] });
	console.log(JSON.stringify(inspector.summary(), null, 2));
	if (!query) {
		console.log("\nRecord types");
		for (const [type, n] of Object.entries(inspector.countsByType()).sort((a, b) => b[1] - a[1])) {
			console.log("  " + String(n).padStart(5) + "  " + type);
		}
		return;
	}
	const [, entity, x, y, path] = query;
	const result = inspector.field({ entity, x: Number(x), y: Number(y) }, path);
	console.log("\n" + JSON.stringify(result, null, 2));
	console.log("Restoration is untested. Compare the live worlds to verify preservation.");
	if (!result.anchorResolved) fail("Unknown field value because the entity could not be identified.");
	if (!result.inPayload) {
		console.log("The requested path is absent on this entity.");
		if (result.pathHints.length) {
			console.log("Other paths with the same field name include " + result.pathHints.join(", ") + ".");
		}
		process.exitCode = result.pathHints.length ? 2 : 1;
	}
}

async function cmdProbe() {
	if (flag("--offline")) {
		const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
			offline: { type: "boolean" }, save: { type: "string" }, wait: { type: "string", default: "0" },
		} });
		const wait = Number(values.wait);
		if (!positionals.length || !(wait >= 0 && wait <= 60)) {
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
	const [platform, target] = rest.filter(a => !a.startsWith("--"));
	if (!platform || !target) fail("usage: probe <platform> <entity>@<x>,<y>:<dotted.path> [--host N]\n       probe --offline <lua or file.lua> [...]");
	const host = Number(valueOf("--host") || 1);
	const result = probeProperty({ platform, target, host });
	console.log(JSON.stringify(result, null, 2));
	process.exit(0);
}

async function cmdBlackbox() {
	const [sub, path] = rest.filter(a => !a.startsWith("--"));
	if (sub !== "explain" || !path) fail("usage: blackbox explain <bundle.json> [--json]");
	const report = explainBlackBoxFile(path);
	if (flag("--json")) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(formatExplanation(report));
	}
	process.exit(0);
}

async function cmdLog() {
	const VALUE_FLAGS = new Set(["--field", "--from-file"]);
	const positionals = [];
	for (let i = 0; i < rest.length; i++) {
		if (VALUE_FLAGS.has(rest[i])) { i++; continue; }
		if (rest[i].startsWith("--")) continue;
		positionals.push(rest[i]);
	}
	const field = valueOf("--field");
	const asJson = flag("--json");
	const usage = "usage:\n"
		+ "  log <transferId|latest> --field <dotted.path> [--json]\n"
		+ "  log <transferId|latest> --list\n"
		+ "  log dump <host> <name-or-glob> [--field <path>] [--newest]\n"
		+ "  log --from-file <store.json> <transferId|latest> --field <path>";

	if (positionals[0] === "dump") {
		const [, hostArg, glob] = positionals;
		if (!hostArg || !glob) fail(usage);
		const host = Number(hostArg);
		if (!Number.isInteger(host)) fail(`log dump: host must be an integer host number such as 1 or 2, got "${hostArg}"`);
		const matches = logq.listDumps(host, glob);
		if (!matches.length) {
			fail(`log dump: no file matching "${glob}" in host ${host}'s script-output.\n`
				+ "  A MISSING DUMP IS NOT AN ABSENT VALUE: every debug_* write is gated on the plugin's\n"
				+ "  debug_mode (module/utils/debug-export.lua). Enable it and re-run the operation.");
		}
		if (flag("--list") || !field) {
			for (const m of matches) console.log(`${m.size.toString().padStart(10)}  ${m.path}`);
			process.exit(0);
		}
		if (matches.length > 1 && !flag("--newest")) {
			fail(`log dump: "${glob}" matches ${matches.length} files — refusing to guess. Name one, or\n`
				+ `pass --newest.\n  ${matches.map(m => m.path).join("\n  ")}`);
		}
		const chosen = matches[0];
		const doc = logq.readDump(host, chosen.path);
		const result = logq.resolvePath(doc, field);
		if (!result.ok) fail(formatMiss(result, { query: field, subject: chosen.path }), 2);
		console.log(chosen.path);
		console.log(logq.formatValue(field, result.value));
		process.exit(0);
	}

	const fromFile = valueOf("--from-file");
	const store = fromFile ? logq.readStoreFile(fromFile) : logq.readTransactionLogStore();
	const selector = positionals[0];

	if (flag("--list")) {
		const source = fromFile || `${logq.STORE.container}:${logq.STORE.path}`;
		console.log(`${store.length} transaction log entr${store.length === 1 ? "y" : "ies"} in ${source}`);
		for (const [index, entry] of store.entries()) {
			console.log(`  ${String(index).padStart(3)}  ${logq.describeEntry(entry, index, store.length)}`);
		}
		if (store.length) console.log(`(\`latest\` resolves to #${store.length - 1}, ${store.at(-1).transferId})`);
		process.exit(0);
	}

	if (!selector || !field) fail(usage);
	const { entry, index } = logq.selectEntry(store, selector);
	const result = logq.resolvePath(entry, field);
	if (!result.ok) {
		if (asJson) console.log(JSON.stringify({ ok: false, query: field, transferId: entry.transferId, miss: result }, null, 2));
		fail(formatMiss(result, { query: field, subject: entry.transferId }), 2);
	}
	if (asJson) {
		console.log(JSON.stringify({ ok: true, query: field, transferId: entry.transferId, value: result.value }, null, 2));
		process.exit(0);
	}
	console.log(logq.describeEntry(entry, index, store.length));
	console.log(logq.formatValue(field, result.value));
	process.exit(0);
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

async function cmdMutation() {
	if (flag("--lua")) {
		const { luaMutationRun } = await import("./lua-mutation.mjs");
		const casesFile = valueOf("--cases");
		const tests = rest.flatMap((arg, i) => arg === "--test" && rest[i + 1] ? [rest[i + 1]] : []);
		let input;
		if (casesFile) input = JSON.parse(readFileSync(casesFile, "utf8"));
		else if (valueOf("--file") && valueOf("--find") !== null && valueOf("--replace") !== null && tests.length > 0) {
			input = { name: valueOf("--name") || `${valueOf("--file")}: ${valueOf("--find")}`, file: valueOf("--file"),
				find: valueOf("--find"), replace: valueOf("--replace"), tests };
		} else {
			fail("usage: mutation --lua --cases <file.json>\n"
				+ "       mutation --lua --file <module .lua path> --find <exact string> --replace <string> --test <tests/...lua> [--test ...] [--name <label>]");
		}
		const report = luaMutationRun(input);
		const { killed, survived, invalid, notApplied } = report.summary;
		console.log(`${killed} killed, ${survived} survived, ${invalid} invalid, ${notApplied} not applied`);
		process.exit(report.summary.ok ? 0 : 1);
	}
	const file = valueOf("--file");
	const find = valueOf("--find");
	const replace = valueOf("--replace");
	if (!file || find === null || replace === null) {
		fail("usage: mutation --file <path> --find <exact string> --replace <mutant string> [--baseline]");
	}
	const killed = mutationRun({ file, find, replace, baseline: flag("--baseline") });
	process.exit(killed && process.exitCode !== 1 ? 0 : 1);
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
		const { arrivalDifferences, coverageOffline, remaining } = await import("./coverage.mjs");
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
	const VALUE_FLAGS = new Set(["--class", "--per-type", "--host", "--md", "--json"]);
	const platforms = [];
	const stray = [];
	let live = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === "--live") {
			live = true;
			while (i + 1 < rest.length && !rest[i + 1].startsWith("--")) platforms.push(rest[++i]);
		} else if (VALUE_FLAGS.has(arg)) {
			i++;
		} else if (!arg.startsWith("--")) {
			stray.push(arg);
		}
	}
	if (live && platforms.length === 0) fail("--live needs at least one platform name after it");
	if (stray.length > 0) {
		fail(`platform names only make sense after --live (offline needs no cluster): ${stray.join(", ")}\n`
			+ "usage: coverage [--live <platform>...] [--class A,B] [--per-type 2] [--host 1] [--md <path>] [--json <path>]");
	}
	const { coverageOffline, enrichLive, renderChecklist, summarize } = await import("./coverage.mjs");
	const classes = valueOf("--class")?.split(",").map(s => s.trim());
	let report = coverageOffline({ classes });
	if (platforms.length > 0) {
		report = await enrichLive(report, {
			platforms,
			host: Number(valueOf("--host") ?? 1),
			perType: Number(valueOf("--per-type") ?? 2),
		});
	}
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { dirname, join } = await import("node:path");
	const mdPath = valueOf("--md") ?? join(tmpdir(), "testkit-coverage-checklist.md");
	mkdirSync(dirname(mdPath), { recursive: true });
	writeFileSync(mdPath, renderChecklist(report));
	const jsonPath = valueOf("--json");
	if (jsonPath) writeFileSync(jsonPath, JSON.stringify(report, null, 2));
	console.log(summarize(report));
	console.log(`checklist: ${mdPath}${jsonPath ? `\njson: ${jsonPath}` : ""}`);
}

async function cmdClient() {
	const { clientCommand } = await import("./client.mjs");
	return clientCommand(rest);
}

const COMMANDS = { check: cmdCheck, inspect: cmdInspect, probe: cmdProbe, blackbox: cmdBlackbox, log: cmdLog, api: cmdApi, mutation: cmdMutation, coverage: cmdCoverage, client: cmdClient };
if (!COMMANDS[command]) {
	fail(`usage: node tools/tests/testkit/cli.mjs <${Object.keys(COMMANDS).join("|")}> [...]`);
}
COMMANDS[command]().catch(error => fail(`testkit ${command} failed: ${error.message}`, 2));
