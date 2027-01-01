import { elapsed, type TimingRecord } from "../../shared/timing.js";
import type { LogDetail } from "../shared/view-models.js";
import { record } from "./evidence.js";
import { timingMs as ms } from "./MeasuredTiming.js";

export function measurements(detail?: LogDetail): TimingRecord[] {
	if (!detail || detail.detailRetained === false || detail.detailUnreadable) return [];
	const rows = record(detail.summary?.timing).records;
	return Array.isArray(rows) ? rows : [];
}

export function phases(detail?: LogDetail): TimingRecord[] {
	return measurements(detail).filter(r => ["source-lua", "destination-lua", "recovery-lua"].includes(r?.owner)
		&& typeof r.stage === "string" && r.stage.length > 0 && !!r.clockId && !!r.id && r.kind === "execution" && r.batch == null && r.status === "completed"
		&& !r.error && elapsed(r) !== null && typeof r.executionMs === "number" && Number.isFinite(r.executionMs) && r.executionMs >= 0)
		.sort((a, b) => elapsed(b)! - elapsed(a)!);
}

export function matchingStages(current: TimingRecord, candidates: TimingRecord[]) {
	if (current.instanceId == null || !Number.isSafeInteger(current.instanceId) || current.instanceId < 0) return [];
	return candidates.filter(r => r.owner === current.owner && r.stage === current.stage
		&& current.instanceId === r.instanceId && current.parent === r.parent);
}

export const stageName = (r: TimingRecord) => r.owner.replace("-lua", "") + " · " + r.stage.replaceAll("_", " ");
export const stageKey = (r: TimingRecord) => JSON.stringify([r.clockId, r.id]);
export const change = (n: number) => (n > 0 ? "+" : "") + ms(n);

export const outside = (r: TimingRecord) => r.executionMs! <= elapsed(r)! ? elapsed(r)! - r.executionMs! : null;

export function comparePhases(current: TimingRecord[], baseline: TimingRecord[]) {
	return current.map(b => {
		const matches = matchingStages(b, baseline);
		const a = matches.length === 1 ? matches[0] : undefined;
		return {
			a, b, ambiguous: matches.length > 1,
			span: a ? elapsed(b)! - elapsed(a)! : null,
			work: a ? b.executionMs! - a.executionMs! : null,
			other: a && outside(a) !== null && outside(b) !== null ? outside(b)! - outside(a)! : null,
			ticks: a?.ticksElapsed != null && b.ticksElapsed != null ? b.ticksElapsed - a.ticksElapsed : null,
		};
	});
}

export type Comparison = ReturnType<typeof comparePhases>[number];

// Only adjacent, complete samples on one local clock can establish a gap between batches.
export function batchEvidence(stage: TimingRecord, detail?: LogDetail) {
	const samples = measurements(detail).filter(r => r?.clockId === stage.clockId && r.owner === stage.owner && r.instanceId === stage.instanceId
		&& r.stage === stage.stage && r.batch != null).sort((a, b) => a.batch! - b.batch!);
	if (!samples.length) return "No individual batch samples recorded.";
	if (stage.truncated || samples.some(r => r.truncated) || samples.length !== stage.batchCount || samples.some((r, i) => r.batch !== i + 1
		|| r.status !== "completed" || r.error || elapsed(r) === null || (i > 0 && r.startMs! < samples[i - 1].endMs!))) {
		return "Incomplete or inconsistent batch samples. Gaps unknown.";
	}
	if (samples.length === 1) return "One recorded batch.";
	const gaps = samples.slice(1).map((r, i) => r.startMs! - samples[i].endMs!);
	const longest = Math.max(...gaps);
	return ms(gaps.reduce((sum, gap) => sum + gap, 0)) + " between batches. Longest gap " + ms(longest)
		+ " after batch " + (gaps.indexOf(longest) + 1) + ".";
}
