export const DISPOSITIONS = ["track", "derived", "ignore", "defer"];

export function validateTriageEntries(entries) {
	const problems = [];
	const seen = new Set();
	for (const entry of entries) {
		if (!entry || !/^Lua\w+$/.test(entry.class) || typeof entry.attribute !== "string" || !/^\w+$/.test(entry.attribute)
			|| typeof entry.reason !== "string" || !entry.reason.trim()
			|| !DISPOSITIONS.includes(entry.disposition)) {
			problems.push(`${JSON.stringify(entry)} — every entry needs class, attribute, a disposition in `
				+ `[${DISPOSITIONS.join(", ")}], and a non-empty reason`);
			continue;
		}
		const key = `${entry.class}.${entry.attribute}`;
		if (seen.has(key)) { problems.push(`"${key}" appears twice — one decision per attribute`); continue; }
		seen.add(key);
	}
	return problems;
}
