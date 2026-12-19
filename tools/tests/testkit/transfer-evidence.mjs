// The dashboard replays verified readings. Its two examples run the real comparator on copies.
import { isDeepStrictEqual } from "node:util";
import { galleryVerdict } from "../../../tests/lab-gallery/verdict.mjs";
import requirements from "../../../tests/lab-gallery/requirements.json" with { type: "json" };

const lane = requirements.properties.find(c => c.property === "LuaEntity.pickup_from_left_lane");
const magazines = requirements.sourceChest.filter(item => item.name === "firearm-magazine").map(item => item.slot);
const pickup = row => row.property === lane.property && row.fixture === lane.fixture;
const stack = (reading, slot) => reading.chest.find(item => item.slot === slot);

function scenario(data, verdict) {
	const original = data.measurements[0].chest;
	const points = data.measurements.map(reading => {
		const { host, stage, owner, ownership } = reading;
		const value = data.observations.find(r => pickup(r) && r.stage === stage)?.value;
		const rounds = magazines.map(slot => stack(reading, slot).rounds);
		return { stage, host, platform: owner.index, pickup: value ?? null, rounds,
			from: ownership?.source, to: ownership?.destination };
	});
	if (data.fault) {
		// Only the mismatch was recorded on the rejected platform. Never fill its chest from the source.
		const live = / live=(true|false)$/.exec(data.fault.mismatch);
		points.splice(1, 0, { stage: "rejected", host: points[1].to, pickup: live ? live[1] === "true" : null });
	}
	const matching = original.filter(item =>
		data.measurements.every(m => isDeepStrictEqual(item, stack(m, item.slot)))).map(item => item.slot);
	return { verification: verdict.verification, reason: verdict.reason, points, matching, inventory: original,
		injections: data.fault && { source: data.fault.sourceCount, destination: data.fault.count } };
}

export function transferEvidence({ record, control, fault }, pin) {
	const round = control.data;
	if (!round) return { record, round: control, fault };
	const result = {
		record, magazines,
		round: scenario(round, control),
		fault: fault.data ? scenario(fault.data, fault) : fault,
	};
	// Only compare the original and the changed arrival in the two illustrative views.
	function example(change) {
		const copy = structuredClone(round);
		change(copy);
		const verdict = galleryVerdict(copy, pin);
		copy.measurements = copy.measurements.slice(0, 2);
		return scenario(copy, verdict);
	}
	result.swap = example(copy => {
		const [a, b] = magazines.map(slot => stack(copy.measurements[1], slot));
		[a.rounds, b.rounds] = [b.rounds, a.rounds];
	});
	result.missing = example(copy => {
		delete copy.observations.find(r => pickup(r) && r.stage === "transfer").value;
	});
	return result;
}
