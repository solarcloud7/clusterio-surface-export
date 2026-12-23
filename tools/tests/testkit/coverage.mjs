// The API pin defines discoverable properties. Only an explicit decision changes the ledger.
// A live sample describes one world and cannot establish a round trip.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadIndex } from "./api-oracle.mjs";
import { galleryEvidence } from "./property-evidence.mjs";
import { tagClaims } from "../../../tests/lab-gallery/name-tags.mjs";
import { history, inventoryTable, preservationInventory } from "../../../tests/lab-gallery/preservation.mjs";
import { transferScenarios } from "../../../tests/lab-gallery/item-loss.mjs";
import { differingMembers } from "../../../tests/lab-gallery/reference-diff.mjs";
import manifest from "../../../tests/lab-gallery/manifest.json" with { type: "json" };
import { entityFlags, flagDrift } from "../../../docker/seed-data/external_plugins/surface_export/scripts/entity-flags.mjs";

import { DISPOSITIONS, validateTriageEntries } from "./decisions.mjs";
export { DISPOSITIONS, validateTriageEntries };

const here = path.dirname(fileURLToPath(import.meta.url));
const TRIAGE_PATH = path.join(here, "coverage-triage.json");

export const DEFAULT_CLASSES = ["LuaEntity", "LuaItemStack", "LuaInventory", "LuaTrain", "LuaSpacePlatform"];
// A decision on any other class stays visible without listing that class's undecided members.
export const contractClasses = entries => [...new Set([...DEFAULT_CLASSES, ...entries.map(e => e.class)])];


const PROTOTYPE_PAIR = { LuaEntity: "LuaEntityPrototype", LuaItemStack: "LuaItemPrototype" };
const ENTITIES_PER_CALL = 4;
const VALUE_CHARS = 120;
function member(index, className, attribute) {
	return ((index.classes || {})[className] || {})[attribute];
}

function isRw(d) {
	return d && d.kind === "attribute" && d.read === true && d.write === true;
}

export function writableAttributes(className) {
	const index = loadIndex();
	const members = (index.classes || {})[className];
	if (!members) throw new Error(`${className} is not in the vendored API index`);
	return {
		pin: index.application_version,
		attributes: Object.entries(members)
			.filter(([, d]) => isRw(d))
			.map(([name, d]) => ({
				name,
				subclasses: Array.isArray(d.subclasses) ? d.subclasses : null,
				doc: d.doc ?? null,
				definingClass: d.inherited_from ?? className,
			}))
			.sort((a, b) => a.name.localeCompare(b.name)),
	};
}

export function readTriageFile() {
	const parsed = JSON.parse(readFileSync(TRIAGE_PATH, "utf8"));
	if (!Array.isArray(parsed.entries)) {
		throw new Error(`${TRIAGE_PATH} must carry { entries: [{ class, attribute, disposition, reason }] }`);
	}
	return parsed.entries;
}

export function writeTriageFile(entries) {
	const problems = validateTriageEntries(entries);
	if (problems.length) throw new Error(problems.join("\n"));
	const temp = TRIAGE_PATH + "." + process.pid + ".tmp";
	writeFileSync(temp, JSON.stringify({ entries }, null, "\t") + "\n");
	renameSync(temp, TRIAGE_PATH);
}

export function loadTriage() {
	const entries = readTriageFile();
	const problems = validateTriageEntries(entries);
	if (problems.length) throw new Error(problems.join("\n"));
	return entries;
}

// Omission is never an instruction to delete. A partial UI save touches only explicit changes.
export function applyDecisions(entries, changes, classes) {
	if (!Array.isArray(changes) || !changes.length) throw new Error("No decisions submitted");
	const next = new Map(entries.map(e => [e.class + "." + e.attribute, e]));
	const changed = new Set();
	for (const { class: cls, attribute, disposition, reason } of changes) {
		const key = cls + "." + attribute;
		const prior = next.get(key);
		if (changed.has(key) || !classes.includes(cls) || (!prior && !isRw(member(loadIndex(), cls, attribute)))) {
			throw new Error("Duplicate or unknown property " + key);
		}
		changed.add(key);
		if (disposition === "open") next.delete(key);
		else next.set(key, { ...prior, class: cls, attribute, disposition, reason: reason?.trim() });
	}
	const result = [...next.values()];
	const problems = validateTriageEntries(result);
	if (problems.length) throw new Error(problems.join("\n"));
	return result;
}

export function markTriage({ class: className, attribute, disposition, reason }) {
	const index = loadIndex();
	if (!DISPOSITIONS.includes(disposition)) {
		throw new Error(`disposition must be one of [${DISPOSITIONS.join(", ")}], got "${disposition}"`);
	}
	if (typeof reason !== "string" || !reason.trim()) {
		throw new Error("a mark needs a non-empty reason — the reason IS the context the checklist exists for");
	}
	if (!member(index, className, attribute)) {
		throw new Error(`${className}.${attribute} is not in the pinned API — nothing to mark`);
	}
	const entries = readTriageFile();
	if (entries.some(e => e.class === className && e.attribute === attribute)) {
		throw new Error(`${className}.${attribute} already has a decision — unmark it first`);
	}
	entries.push({ class: className, attribute, disposition, reason: reason.trim() });
	writeTriageFile(entries);
	loadTriage();
	return { message: `${className}.${attribute} → ${disposition.toUpperCase()}: ${reason.trim()}` };
}

export function unmarkTriage({ class: className, attribute }) {
	const entries = readTriageFile();
	const remaining = entries.filter(e => !(e.class === className && e.attribute === attribute));
	if (remaining.length === entries.length) {
		throw new Error(`${className}.${attribute} has no triage entry to remove`);
	}
	writeTriageFile(remaining);
	return { message: `${className}.${attribute} → OPEN (decision removed)` };
}

// Several readings can be required for a single historical contract.
const additionalCases = new Map([
	["LuaEntity.item_requests", ["ghost_a_requests", "ghost_b_requests", "proxy_requests"]],
	["LuaEntity.ghost_name / settings", ["ghost_settings"]],
	["LuaLogisticSection.filters", ["hub_requests", "hub_automatic_requests", "signals", "shared_list"]],
	["LuaEntity.energy", ["stored_energy"]],
	["LuaEntity.backer_name", ["backer_name"]],
	["LuaSpacePlatform.name", ["platform_name"]],
	["LuaArithmeticCombinatorControlBehavior.parameters", ["combinator_settings"]],
	["LuaBurner.remaining_burning_fuel", ["burner_fuel"]],
	["LuaInventory.get_bar", ["bar"]],
	["LuaEntity.direction", ["direction"]],
	["LuaItemStack.export_stack", ["book", "book_label", "page_count"]],
	["LuaItemStack.get_entity_filter", ["planner"]],
	["defines.inventory.character_corpse", ["corpse_loot"]],
]);

const magazineFields = ["LuaItemStack.ammo", "LuaItemStack.durability"];
// The fields Gallery reads on its test ship for one API member.
export const testShipFields = property => additionalCases.get(property) ??
	(magazineFields.includes(property) || history.some(h => h.property === property) ? [property.split(".")[1]] : []);

// Must-keep properties with a demonstrated arrival and a demonstrated refusal.
const refusedLosses = new Map([
	["LuaLogisticSection.filters", {
		contract: "Keep every hand-set request and constant combinator signal exactly. Keep item, quality and amount of each automatic request. Join a named list the destination already has and leave it as it was.",
		arrival: "Hub requests and combinator signals arrived unchanged, and joined the destination's own list of the same name",
		refusal: "One raised amount in the hub's requests or a combinator's signals refused the transfer",
	}],
	["LuaEntity.energy", {
		contract: "Release accumulators, turrets, roboports and lightning collectors with the charge their originals held.",
		arrival: "An accumulator in sunlight was released with exactly its original charge",
		refusal: "One joule less on the copy refused the transfer",
	}],
	["LuaEntity.backer_name", {
		contract: "Keep the names of labs, radars, roboports, locomotives and train stops.",
		arrival: "A named lab and radar arrived with their own names",
		refusal: "Another name on the copy's lab refused the transfer",
	}],
	["LuaSpacePlatform.name", {
		contract: "Keep the platform's name unless another platform on the destination has it.",
		arrival: "The test platform arrived with its own name",
		refusal: "A number the copy did not need refused the transfer",
	}],
	["LuaArithmeticCombinatorControlBehavior.parameters", {
		contract: "Keep every signal, constant, network and operation. The game may add a first constant of 0.",
		arrival: "Two combinators arrived with their own settings",
		refusal: "One changed constant on the copy refused the transfer",
	}],
	["LuaBurner.remaining_burning_fuel", {
		contract: "Keep the fuel being burned, what is left of it and the heat the machine held before the lock. A burner inserter may spend 14,000 J extending its arm after release.",
		arrival: "A stopped burner inserter with coal, an empty one, a warm generator and a hot biochamber with modules arrived unchanged",
		refusal: "One joule less of burning coal on the copy refused the transfer",
	}],
]);
// A transfer scenario that reads the property itself before and after.
const scenarioCases = new Map([["LuaItemStack.spoil_percent", "omnibus-spoilage-midspoil"]]);

export function coverageOffline({ classes: requested, triage = loadTriage(), evidence, runDirectory, gallery } = {}) {
	const classes = requested ?? contractClasses(triage);
	const index = loadIndex();
	const flags = entityFlags();
	const readings = gallery ?? (evidence ? { properties: evidence } : galleryEvidence(index.application_version, { runDirectory }));
	const proofs = Map.groupBy(readings.properties, r => r.property);
	const results = new Map();
	if (readings.control?.verification === "passed") {
		results.set("Gallery/gate-item-loss", "passed");
		for (const f of transferScenarios(manifest).run) results.set("Gallery/" + f.id, "passed");
		if (readings.fault?.verification === "passed") {
			results.set("existing behavior/LuaEntity.item_requests / refusal", "passed");
			results.set("existing behavior/LuaEntity.ghost_name / settings refusal", "passed");
			for (const property of refusedLosses.keys()) results.set("existing behavior/" + property + " / refusal", "passed");
		}
		for (const field of [...magazineFields, ...additionalCases.keys()]) {
			results.set("existing behavior/" + field, "passed");
		}
		for (const entry of history) {
			const value = readings.control.data.state.before.values[entry.property.split(".")[1]];
			if (value !== undefined) results.set(entry.group + "/" + entry.property,
				entry.group === "applicability" ? value + " candidate prototypes, transfer unknown" : "passed");
		}
	}
	if (readings.control?.verification === "failed" && readings.control.field) {
		const spec = history.find(h => h.property.split(".")[1] === readings.control.field);
		if (spec) results.set(spec.group + "/" + spec.property, "failed");
		for (const [property, fields] of additionalCases) {
			if (fields.includes(readings.control.field)) results.set("existing behavior/" + property, "failed");
		}
	}
	const floor = JSON.parse(readFileSync(new URL("../../../docker/seed-data/external_plugins/surface_export/scripts/factorio-api-floor-index.json", import.meta.url)));
	const decisionByKey = new Map(triage.map(e => [`${e.class}.${e.attribute}`, e]));
	const forceNames = new Set(Object.entries((index.classes || {}).LuaForce || {})
		.filter(([, d]) => d.kind === "attribute").map(([n]) => n));

	let pin = null;
	const byClass = [];
	for (const className of classes) {
		const decisions = triage.filter(e => e.class === className);
		const missing = !index.classes[className] && (decisions.length || DEFAULT_CLASSES.includes(className));
		const decidedOnly = !requested && !DEFAULT_CLASSES.includes(className);
		const found = missing || decidedOnly
			? { attributes: [], pin: index.application_version } : writableAttributes(className);
		pin = found.pin;
		const protoPair = PROTOTYPE_PAIR[className];
		const protoNames = protoPair
			? new Set(Object.entries((index.classes || {})[protoPair] || {})
				.filter(([, d]) => d.kind === "attribute").map(([n]) => n))
			: null;
		const listed = new Set(found.attributes.map(a => a.name));
		const unlisted = decisions.filter(e => !listed.has(e.attribute)).map(e => {
			const d = member(index, className, e.attribute);
			return d ? { name: e.attribute, subclasses: Array.isArray(d.subclasses) ? d.subclasses : null, doc: d.doc ?? null,
				definingClass: d.inherited_from ?? className, readOnly: !isRw(d) }
				: { name: e.attribute, subclasses: ["Review API change"], retired: true };
		});
		const bySubclass = new Map();
		const universal = [];
		for (const a of [...found.attributes, ...unlisted]) {
			const decision = decisionByKey.get(`${className}.${a.name}`);
			const type = className === "LuaEntity" && flags.get(a.name);
			const drift = type ? flagDrift(new Map([[a.name, type]]), index, floor) : [];
			const row = {
				class: className,
				attribute: a.name,
				doc: a.doc,
				definingClass: a.definingClass,
				docUrl: a.retired ? null : `https://lua-api.factorio.com/${pin}/classes/${a.definingClass}.html#${a.name}`,
				api: a.retired || drift.length ? "review" : a.readOnly ? "read-only" : "writable",
				original: decision?.original ?? null,
				implementation: type ? "mapped" : "unknown",
				scope: type ? `${type} · specific_data.${a.name}` : null,
				verification: "unknown",
				warnings: [
					...drift,
					...(a.retired ? ["No matching read/write attribute at this pin. Decision retained for review."] : []),
					...(a.readOnly ? ["Not directly writable at this pin. Review if it was writable when decided."] : []),
					...(className !== "LuaForce" && forceNames.has(a.name)
						? ["same name on LuaForce — force/research-scoped; an entity-level write rides on or fights the force value"] : []),
					...(protoNames && protoNames.has(a.name)
						? [`same name on ${protoPair} — likely a prototype-derived default`] : []),
				],
				disposition: decision ? decision.disposition : null,
				reason: decision ? decision.reason : null,
				sample: null, types: null,
			};
			const cases = proofs.get(className + "." + a.name);
			if (cases) {
				const matches = row.api !== "review" && cases.every(c => c.type === type);
				row.verification = cases.some(c => c.verification === "failed") ? "failed" :
					matches && cases.every(c => c.verification === "passed") ? "passed" : "unknown";
				row.evidence = cases.map(c => c.fixture + " — " + c.reason).join(". ") +
					(matches ? "" : ". Review the API mapping");
				row.contract = [...new Set(cases.map(c => c.rule))].join(" ");
				row.fixture = cases.map(c => c.fixture).join(", ");
			}
			const scenario = scenarioCases.get(className + "." + a.name);
			if (scenario && !cases) {
				row.fixture = scenario;
				row.contract = manifest.fixtures.find(f => f.id === scenario).testCard.law;
				if (results.get("Gallery/" + scenario) === "passed" && row.api !== "review") {
					row.verification = "passed";
					row.implementation = "exercised";
					row.evidence = "Game 1 → Game 2 · " + row.contract + " No test damages it to prove a refusal";
				}
			}
			const spec = history.find(h => h.property === className + "." + a.name);
			if (spec && results.get(spec.group + "/" + spec.property) === "failed") {
				row.verification = "failed";
				row.evidence = readings.control.reason;
				row.fixture = "gallery-preservation";
				row.contract = spec.rule;
			}
			if (spec && results.get(spec.group + "/" + spec.property) === "passed" && row.api !== "review") {
				row.contract = [row.contract, spec.rule].filter(Boolean).join(" ");
				row.fixture = [row.fixture, "gallery-preservation"].filter(Boolean).join(", ");
				row.evidence = [row.evidence, "Game 1 → Game 2 · " + spec.rule].filter(Boolean).join(". ");
				if (!cases) {
					row.verification = "passed";
					row.implementation = "exercised";
				}
			}
			const proven = refusedLosses.get(className + "." + a.name);
			if (proven) {
				const status = suffix => results.get("existing behavior/" + className + "." + a.name + suffix) ?? "unknown";
				row.fixture = "gallery-preservation";
				row.contract = proven.contract;
				row.claims = [{ behavior: proven.arrival, verification: status("") },
					{ behavior: proven.refusal, verification: status(" / refusal") }];
				row.evidence = row.claims.map(c => c.behavior + " — " + c.verification).join(". ");
				const all = row.claims.map(c => c.verification);
				row.verification = all.includes("failed") ? "failed" : row.api !== "review" && all.every(v => v === "passed") ? "passed" : "unknown";
				if (row.verification === "passed") row.implementation = "exercised";
			}
			if (spec?.property === "LuaEntity.name_tag") {
				row.fixture = "Gallery same-save pair";
				row.contract = "Keep each platform’s wall and loader tags. Refuse a collision and protect both originals.";
				row.claims = [{ behavior: "Wall and loader labels reached an empty destination", verification: row.verification },
					{ behavior: "Missing loader tag stopped export with the original unlocked",
						verification: readings.fault?.verification === "passed" && readings.fault.data?.state?.sourceRefusal ? "passed" : "unknown" },
					...(readings.tags?.claims ?? tagClaims({})),
					{ behavior: "Tags survive a save and reload", verification: "unknown" }];
				row.evidence = row.claims.map(c => c.behavior + " — " + c.verification).join(". ");
				if (row.verification !== "failed") {
					row.verification = row.api === "review" ? "unknown" : readings.tags?.verification ?? "unknown";
				}
				results.set(spec.group + "/" + spec.property, row.verification);
			}
			if (a.subclasses === null) { universal.push(row); continue; }
			const key = a.subclasses.join(", ");
			if (!bySubclass.has(key)) bySubclass.set(key, []);
			bySubclass.get(key).push(row);
		}
		byClass.push({
			className, decidedOnly,
			apiWarning: missing ? className + " is absent from this API pin. Review the class." : null,
			writable: found.attributes.length,
			universal,
			subclassSections: [...bySubclass.entries()].sort((a, b) => a[0].localeCompare(b[0]))
				.map(([subclass, sectionRows]) => ({ subclass, rows: sectionRows })),
		});
	}

	const report = { mode: "offline", pin, classes, byClass, live: null,
		observationCoverage: readings.tags?.coverage ?? "Independent observation coverage is unknown." };
	return { ...report, preservation: preservationInventory(allRows(report), results) };
}

export function allRows(report) {
	return report.byClass.flatMap(c => [...c.universal, ...c.subclassSections.flatMap(s => s.rows)]);
}

function sweepLua(platformIndex, force, targets, attributeNames) {
	const attrList = attributeNames.map(a => `"${a}"`).join(",");
	const targetList = targets
		.map(t => `{name="${t.name}",x=${t.position.x},y=${t.position.y}}`)
		.join(",");
	return `
local attrs = {${attrList}}
local targets = {${targetList}}
local p
for _, pl in pairs(game.forces['${force}'].platforms) do if pl.index == ${platformIndex} then p = pl end end
if not (p and p.valid and p.surface and p.surface.valid) then
  return { success = false, error = 'platform ${platformIndex} has no valid surface' }
end
local s = p.surface
local out = {}
for _, t in ipairs(targets) do
  local ok_find, found = pcall(function()
    return s.find_entities_filtered{ name = t.name, position = { t.x, t.y }, radius = 0.2 }
  end)
  local e = ok_find and found and found[1]
  local row = { name = t.name, x = t.x, y = t.y }
  if not e then
    row.missing = true
  else
    row.type = e.type
    local vals = {}
    for _, a in ipairs(attrs) do
      local ok, v = pcall(function() return e[a] end)
      if not ok or v == nil then
        vals[a] = { kind = "unknown", v = ok and "nil" or "read failed" }
      else
        if type(v) == 'boolean' or type(v) == 'number' then
          vals[a] = { kind = type(v), v = v }
        elseif type(v) == 'string' then
          vals[a] = { kind = 'string', v = string.sub(v, 1, ${VALUE_CHARS}) }
        elseif type(v) == 'table' then
          local enc_ok, enc = pcall(helpers.table_to_json, v)
          vals[a] = { kind = 'table', v = enc_ok and string.sub(enc, 1, ${VALUE_CHARS}) or '(unencodable table)' }
        else
          local on_ok, on = pcall(function() return v.object_name end)
          vals[a] = { kind = 'object', v = on_ok and on or 'userdata' }
        end
      end
    end
    row.values = vals
  end
  out[#out + 1] = row
end
return { success = true, rows = out }`;
}

function display(cell) {
	if (cell.kind === "string") return JSON.stringify(cell.v);
	if (cell.kind === "object") return `<${cell.v}>`;
	if (cell.kind === "table") return cell.v;
	return String(cell.v);
}

export async function enrichLive(report, { platforms, host = 1, force = "player", perType = 2 }) {
	if (!Array.isArray(platforms) || platforms.length === 0) {
		throw new Error("enrichLive needs { platforms: [name, ...] }");
	}
	const { lua } = await import("../../../tests/lab-gallery/batch-lifecycle.mjs");
	const { exportInspect, resolvePlatformIndex } = await import("./export-inspect.mjs");

	const entityClass = report.byClass.find(c => c.className === "LuaEntity");
	if (!entityClass) throw new Error("--live enriches LuaEntity rows, but LuaEntity is not in the class scope");
	const allRows = [...entityClass.universal, ...entityClass.subclassSections.flatMap(s => s.rows)];
	const rowByAttr = new Map(allRows.filter(r => r.api === "writable").map(r => [r.attribute, r]));
	const attributeNames = [...rowByAttr.keys()].sort();

	let entitiesSampled = 0;
	let entitiesNotFoundLive = 0;
	for (const platform of platforms) {
		const inspector = await exportInspect({ platform, host, force });
		const entities = inspector.entities.filter(e => e && e.name && e.position);
		if (entities.length === 0) throw new Error(`payload for ${platform} carries no positioned entities`);
		const platformIndex = resolvePlatformIndex(host, platform, force);
		const byType = new Map();
		for (const e of entities) {
			const type = e.type || "(untyped)";
			if (!byType.has(type)) byType.set(type, []);
			if (byType.get(type).length < perType) byType.get(type).push(e);
		}
		const sampled = [...byType.values()].flat();
		entitiesSampled += sampled.length;
		for (let i = 0; i < sampled.length; i += ENTITIES_PER_CALL) {
			const batch = sampled.slice(i, i + ENTITIES_PER_CALL);
			const answer = lua(host, sweepLua(platformIndex, force, batch, attributeNames));
			if (answer === null || typeof answer !== "object" || answer.success !== true) {
				throw new Error(`live sweep failed: ${answer && answer.error ? answer.error : JSON.stringify(answer)}`);
			}
			const rows = Array.isArray(answer.rows) ? answer.rows : Object.values(answer.rows || {});
			if (rows.length !== batch.length) {
				throw new Error(`live sweep returned ${rows.length} rows for a batch of ${batch.length} — the `
					+ "sweep and the payload disagree about which entities exist, so no verdict is safe");
			}
			for (const row of rows) {
				if (row.missing) { entitiesNotFoundLive += 1; continue; }
				for (const [attribute, cell] of Object.entries(row.values || {})) {
					const slot = rowByAttr.get(attribute);
					if (!slot) continue;
					if (cell.kind === "unknown") {
						slot.unknownSamples = (slot.unknownSamples || 0) + 1;
						continue;
					}
					if (slot.types === null) slot.types = [];
					if (!slot.types.includes(row.type)) slot.types.push(row.type);
					if (slot.sample === null) {
						slot.sample = { value: display(cell), at: `${row.name}@${row.x},${row.y}`, platform };
					}
				}
			}
		}
	}
	report.mode = "offline+live";
	report.live = { platforms, host, perType, entitiesSampled, entitiesNotFoundLive };
	return report;
}

export function renderChecklist(report) {
	const lines = [];
	lines.push(`# Property coverage checklist — ${report.mode}, Factorio ${report.pin}`);
	lines.push("");
	lines.push("OPEN means undecided. The checklist records decisions independently of implementation and verification.");
	lines.push("Mapped means an explicit Lua mapping exists. Unknown means this report has no qualifying evidence.");
	lines.push("", report.observationCoverage);
	lines.push("", "## Measured contracts", "");
	for (const row of allRows(report).filter(r => r.contract)) {
		if (row.claims) {
			lines.push("**" + row.class + "." + row.attribute + "** · " + row.fixture, "", row.contract, "",
				...row.claims.map(c => "- " + c.behavior + " — **" + c.verification + "**"), "");
			continue;
		}
		lines.push(`**${row.class}.${row.attribute}** · ${row.fixture}`, "", row.contract, "",
			`**${row.verification}** — ${row.evidence}`, "");
	}
	lines.push(...inventoryTable(report.preservation));
	lines.push("## Property decisions", "", "| Lua API | Decision | Implementation | Verification |",
		"|---|---|---|---|");
	for (const row of allRows(report)) {
		const key = row.class + "." + row.attribute;
		const decision = (row.disposition || "open") + (row.original ? " (was " + row.original.disposition + ")" : "");
		lines.push(`| \`${key}\` | ${decision} | ${row.implementation} | ${row.verification} |`);
	}
	lines.push("");
	if (report.live) {
		lines.push(`Live samples: ${report.live.entitiesSampled} entities from ${report.live.platforms.join(", ")}`
			+ (report.live.entitiesNotFoundLive > 0
				? ` (${report.live.entitiesNotFoundLive} payload entities not found live; excluded)` : "") + ".");
	}
	lines.push("");
	const rowText = r => {
		let text = `- [ ] \`${r.attribute}\``;
		if (r.doc) text += ` — ${r.doc}`;
		text += ` [docs](${r.docUrl})`;
		if (r.sample) text += `\n  - live sample: ${r.sample.value} _(${r.sample.at}, ${r.sample.platform})_`;
		if (r.unknownSamples) text += `\n  - Unknown on ${r.unknownSamples} samples`;
		for (const w of r.warnings) text += `\n  - ⚠ ${w}`;
		return text;
	};
	for (const cls of report.byClass.filter(c => !c.decidedOnly || c.apiWarning)) {
		const openUniversal = cls.universal.filter(r => r.disposition === null);
		const openSections = cls.subclassSections
			.map(s => ({ subclass: s.subclass, rows: s.rows.filter(r => r.disposition === null) }))
			.filter(s => s.rows.length > 0);
		const open = openUniversal.length + openSections.reduce((n, s) => n + s.rows.length, 0);
		lines.push(`## ${cls.className} — ${open} OPEN of ${cls.writable} read+write attributes`);
		if (cls.apiWarning) lines.push(cls.apiWarning);
		lines.push("");
		if (openUniversal.length) {
			lines.push(`### Universal (no subclass restriction) — ${openUniversal.length}`);
			lines.push("");
			for (const r of openUniversal) lines.push(rowText(r));
			lines.push("");
		}
		for (const section of openSections) {
			lines.push(`### ${section.subclass} — ${section.rows.length}`);
			lines.push("");
			for (const r of section.rows) lines.push(rowText(r));
			lines.push("");
		}
	}
	const decided = allRows(report).filter(r => r.disposition !== null);
	if (decided.length) {
		lines.push("## Decided");
		lines.push("");
		for (const disposition of DISPOSITIONS) {
			const rows = decided.filter(d => d.disposition === disposition);
			if (!rows.length) continue;
			const heading = disposition === "track" ? "TRACK — accepted as recording work"
				: disposition === "derived" ? "DERIVED — auto-populated by the game; never write"
					: disposition === "defer" ? "DEFER — owner moved it to a later phase"
						: "IGNORE — out of scope on purpose";
			lines.push(`### ${heading} (${rows.length})`);
			lines.push("");
			for (const d of rows.sort((a, b) => `${a.class}.${a.attribute}`.localeCompare(`${b.class}.${b.attribute}`))) {
				lines.push(`- \`${d.class}.${d.attribute}\` — ${d.reason}` +
					(d.docUrl ? ` [docs](${d.docUrl})` : "") +
					(d.api === "review" ? " **Review API change** " + d.warnings.join(" ") : d.api === "read-only" ? " **Read-only** " + d.warnings.join(" ") : "") +
					(d.original ? ` (Originally ${d.original.disposition} at ${d.original.revision})` : ""));
			}
			lines.push("");
		}
	}
	return lines.join("\n");
}

// What one run's comparison found different on arrival, with any ruling.
export function arrivalDifferences(runDirectory, triage = loadTriage()) {
	const rows = JSON.parse(readFileSync(path.join(runDirectory, "reference/original-vs-arrival.json"), "utf8"));
	return { rows, members: differingMembers(rows, new Map(triage.map(e => [e.class + "." + e.attribute, e]))) };
}

// The list that has to reach zero, with names wherever someone has to act.
export function remaining(report, members) {
	const rows = allRows(report), key = r => r.class + "." + r.attribute;
	const open = rows.filter(r => r.disposition === null), kept = rows.filter(r => r.disposition === "track");
	const unruled = members?.filter(m => !m.ruling).map(m => m.member) ?? [];
	const pending = kept.filter(r => r.verification !== "passed");
	const moved = members?.filter(m => m.ruling === "track").map(m => m.member) ?? [];
	const counts = [...Map.groupBy(open, r => r.class)].map(([name, list]) => name + " " + list.length).join(", ");
	return [
		"To decide " + new Set([...unruled, ...open.map(key)]).size + (members ? "" : " or more"),
		"- " + (members ? unruled.length + " of " + members.length + " differences on arrival" + (unruled.length ? " (" + unruled.join(", ") + ")" : "")
			: "Differences on arrival are unknown. No finished comparison."),
		"- " + open.length + " writable properties" + (counts ? " (" + counts + ")" : ""),
		"Must keep " + kept.length + ", proven " + (kept.length - pending.length),
		...pending.map(r => "- " + key(r) + " — " + r.verification),
		...(moved.length ? ["- " + moved.length + " also differ on arrival. Check each against its ruling (" + moved.join(", ") + ")"] : []),
		"Deferred " + rows.filter(r => r.disposition === "defer").length,
	];
}

export function summarize(report) {
	const parts = report.byClass.filter(c => !c.decidedOnly).map(cls => {
		const open = [...cls.universal, ...cls.subclassSections.flatMap(s => s.rows)]
			.filter(r => r.disposition === null).length;
		return `${cls.className} ${open}/${cls.writable}`;
	});
	const decided = allRows(report).filter(r => r.disposition !== null);
	const byDisposition = DISPOSITIONS
		.map(d => [d, decided.filter(e => e.disposition === d).length])
		.filter(([, n]) => n > 0)
		.map(([d, n]) => `${n} ${d}`);
	return `${report.mode} @ Factorio ${report.pin}: OPEN — ${parts.join(", ")}`
		+ (byDisposition.length ? ` | decided: ${byDisposition.join(", ")}` : "");
}
