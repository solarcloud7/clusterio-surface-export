import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import fixture from "./reference-save.json" with { type: "json" };

export const residentNames = { wall: "resident-wall", loader: "resident-loader" };

function owners(pair, labels, original) {
	return ["wall", "loader"].every(key => {
		const entry = pair?.[key];
		return Number.isSafeInteger(entry?.unit) && entry.unit > 0 && entry.owns === true &&
			entry.tag === labels[key] && (!original || original[key]?.unit === entry.unit);
	});
}

function retained(initial, final) {
	const state = final?.state;
	const now = final?.current;
	return state?.success === true && state.locks === 0 && state.holds === 0 && state.jobs === 0 &&
		state.tombstones === 0 && now?.deleted === 0 && now.released === 0 &&
		initial?.subject?.uid && initial.subject.index === fixture.platforms[fixture.platformName] &&
		initial.surfaces && initial.epoch && isDeepStrictEqual(initial.platforms, fixture.platforms) &&
		["subject", "surfaces", "platforms", "epoch"].every(k => isDeepStrictEqual(initial[k], now[k]));
}

// Positive claims need the readings from both games. A missing observation can never authorize a pass.
export function tagClaims({ tags, start, refusal, attempt, ownership }) {
	const validation = attempt?.validation_result;
	const destination = ownership?.destination;
	const source = ownership?.source;
	const claims = [
		["Incoming wall and loader own the source tags", owners(tags?.sourceTags, fixture.readings) &&
			owners(tags?.arrivedTags, fixture.readings) && source?.gone === true && source.locked === false &&
			destination?.held === false && destination.matches === true && !!ownership.id &&
			destination.receipt?.transfer_id === ownership.id && Number.isSafeInteger(destination.arrival?.index) &&
			destination.arrival.index === destination.receipt.platform_index],
		["Resident wall and loader kept their own tags", owners(tags?.residentTags, residentNames) &&
			owners(tags?.residentAfter, residentNames, tags.residentTags)],
		["Occupied name tag refused the transfer", attempt?.validation_success === false &&
			validation?.failedStage === "entities" && validation.measurementAvailable === true &&
			refusal?.id === attempt.transfer_id && !!refusal?.id && refusal.reason === validation.mismatchDetails &&
			/^The name tag (reference-wall of stone-wall|reference-loader of express-loader) at \(-?\d+\.\d, -?\d+\.\d\) already belongs to something else on this server\. Change one of the two\.$/.test(refusal.reason)],
		["Original source remained intact and unlocked", retained(start?.a, refusal?.rollback?.[1]) &&
			owners(refusal.before?.source, fixture.readings) && owners(refusal.after?.source, fixture.readings, refusal.before.source)],
		["Rejected copy discarded and resident tags intact", retained(start?.b, refusal?.rollback?.[2]) &&
			owners(refusal.before?.resident, fixture.readings) && owners(refusal.after?.resident, fixture.readings, refusal.before.resident)],
	];
	return claims.map(([behavior, observed]) => ({ behavior, verification: observed ? "passed" : "unknown" }));
}

export function readTagEvidence(dir, pin, expectedHash) {
	const hash = createHash("sha256");
	function read(name) {
		const data = readFileSync(join(dir, "reference", name + ".json"));
		hash.update(name).update(data);
		return JSON.parse(data);
	}
	const success = read("fixture"), collision = read("collision/fixture");
	read("drift");
	if (![success, collision].every(f => f.sha256 === fixture.sha256 && f.engineVersion === pin) ||
		!success.distinctResidentTags || collision.distinctResidentTags || read("comparison").complete !== true) {
		throw new Error("Missing or incomplete same-save measurements");
	}
	const claims = tagClaims({
		tags: read("tags"), start: read("collision/startup"), refusal: read("collision/comparison"),
		attempt: read("collision/import"), ownership: read("ownership"),
	});
	const sha256 = hash.digest("hex");
	if (expectedHash !== undefined && expectedHash !== sha256) throw new Error("Same-save readings changed after verification");
	const gap = claims.find(c => c.verification !== "passed");
	return { sha256, claims, verification: gap ? "unknown" : "passed",
		reason: gap ? "Unconfirmed behavior — " + gap.behavior : "Collision refused and distinct tags preserved. Review other differences separately." };
}
