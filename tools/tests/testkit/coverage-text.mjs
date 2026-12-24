// Turns a finished coverage report into text.
import { inventoryTable } from "../../../tests/lab-gallery/preservation.mjs";
import { allRows } from "./coverage.mjs";
import { DISPOSITIONS } from "./decisions.mjs";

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
	lines.push("");
	const rowText = r => {
		let text = `- [ ] \`${r.attribute}\``;
		if (r.doc) text += ` — ${r.doc}`;
		text += ` [docs](${r.docUrl})`;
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
