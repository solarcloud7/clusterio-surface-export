import { readFileSync } from "node:fs";

const probe = readFileSync(new URL("engine-observations.lua", import.meta.url), "utf8")
	.replace(/^\s*--.*$/gm, "").replace(/\s+/g, " ");

// A binary fraction m / 2^n is exactly m * 5^n / 10^n. Keep its digits even when
// the host's usual decimal rendering would make two observations look alike.
function decimal(parts) {
	if (typeof parts === "boolean") return parts;
	const [hi, lo, bits] = parts;
	const m = (BigInt(hi) << 26n) + BigInt(lo);
	const digits = ((m < 0n ? -m : m) * 5n ** BigInt(bits)).toString().padStart(bits + 1, "0");
	return (m < 0n ? "-" : "") + (bits ? digits.slice(0, -bits) + "." + digits.slice(-bits) : digits);
}

export async function observeEngine(cluster) {
	try {
		const result = await cluster.lua(1, probe);
		if (!result?.engine) return { unknown: result?.error || "Missing Factorio observation" };
		for (const sample of Object.values(result.samples)) {
			if (sample.unknown) continue;
			sample.first = decimal(sample.first);
			sample.step = decimal(sample.step);
		}
		for (const row of Object.values(result.numbers)) {
			row.input = decimal(row.input);
			for (const name of ["native", "fallback", "integer", "g17"]) {
				const codec = row[name];
				if (codec?.decoded) codec.decoded = decimal(codec.decoded);
			}
		}
		for (const group of [result.turret, result.assembler]) {
			if (!group || group.unknown) continue;
			for (const row of Object.values(group)) {
				for (const key of ["before", "input", "after"]) {
					if (key in row) row[key] = decimal(row[key]);
				}
			}
		}
		const angle = result.turret?.relative_turret_orientation;
		if (angle?.after !== undefined) {
			angle.matchesFloat32 = Number(angle.after) === Math.fround(Number(angle.input));
		}
		return result;
	} catch (error) {
		return { unknown: error.message };
	}
}
