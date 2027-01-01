import { useEffect, useState } from "react";
import { Button, Select } from "antd";
import { elapsed, type TimingRecord } from "../../shared/timing.js";
import type { SurfaceExportState, TransferSummary } from "../shared/view-models.js";
import { timingMs as ms } from "./MeasuredTiming.js";
import { phases, matchingStages, stageKey as key, stageName, change } from "./profile.js";
import { terminal } from "./evidence.js";

export function Reading({ title, reading, scale }: { title: string; reading: TimingRecord; scale: number }) {
	const span = elapsed(reading)!, work = reading.executionMs!;
	return <section className="se-reading">
		<div className="se-history-title"><strong>{title}</strong><strong>{ms(span)} elapsed</strong></div>
		<div className="se-duration-bar" aria-hidden="true">
			<div style={{ width: scale ? (100 * span / scale) + "%" : "0" }}>
				<span style={{ width: span ? Math.min(100, 100 * work / span) + "%" : "0" }} />
			</div>
		</div>
		<div className="se-history-title"><span className="se-execution">{ms(work)} execution</span>
			<span>{work <= span ? ms(span - work) + " outside measured work" : "Execution exceeds elapsed time"}</span></div>
		<div className="se-scheduling">
			<span>Tick intervals <b>{reading.ticksElapsed ?? "Unknown"}</b></span>
			<span>Ticks with work <b>{reading.workTicks ?? "Unknown"}</b></span>
			<span>Batches <b>{reading.batchCount ?? "Unknown"}</b></span>
		</div>
	</section>;
}

export default function StageProfile({ row, state, requests, load }: {
	row: TransferSummary; state: SurfaceExportState;
	requests: Record<string, { loading: boolean; error?: string }>; load: (id: string) => void;
}) {
	const [choice, setChoice] = useState<string>();
	const [baseline, setBaseline] = useState<string>();
	const live = state.liveStatus === "live";
	useEffect(() => { if (baseline && live) load(baseline); }, [baseline, live]);
	const available = phases(state.logDetails[row.transferId]);
	const current = choice ? available.find(r => key(r) === choice) : available[0];
	if (choice && !current) return <p role="status">The selected measurement is unavailable. <Button onClick={() => setChoice(undefined)}>Reset stage</Button></p>;
	if (!current) return null;
	const options = state.transferSummaries.filter(t => t.transferId !== row.transferId && terminal(t.status)
		&& (t.operationType ?? "transfer") === (row.operationType ?? "transfer"));
	const request = baseline ? requests[baseline] : undefined;
	const matches = baseline && options.some(t => t.transferId === baseline)
		? matchingStages(current, phases(state.logDetails[baseline])) : [];
	const reference = !request?.loading && !request?.error && matches.length === 1 ? matches[0] : undefined;
	const scale = Math.max(elapsed(current)!, reference ? elapsed(reference)! : 0);
	return <section className="se-profile" aria-label="Stage comparison">
		<h3>Stage performance</h3>
		<div className="se-profile-controls">
			<label>Measured stage
				<Select showSearch optionFilterProp="label" aria-label="Measured stage" value={key(current)} onChange={setChoice} options={available.map(r => ({
					value: key(r), label: stageName(r) + (available.some(other => other !== r && other.stage === r.stage && other.owner === r.owner) ? " · " + r.jobId : ""),
				}))} />
			</label>
			<label>Compare with
				<Select allowClear showSearch optionFilterProp="label" aria-label="Compare with" placeholder="Another operation"
					value={baseline} onChange={(id?: string) => setBaseline(id)} options={options.map(t => ({
						value: t.transferId, label: [t.platformName, t.startedAt != null && new Date(t.startedAt).toLocaleString(), t.transferId].filter(Boolean).join(" · "),
					}))} />
			</label>
		</div>
		<div className="se-profile-chart">
			{reference && <Reading title="Baseline" reading={reference} scale={scale} />}
			<Reading title="Selected operation" reading={current} scale={scale} />
			{baseline && !reference && <div role="status" className="se-compare-message">
				{request?.loading ? "Loading baseline…" : request?.error || (!state.logDetails[baseline]
					? "The other operation has not loaded. It loads when the connection returns."
					: matches.length > 1
						? "Several stages match. No comparison was made."
						: "No comparable measurement for this stage on the same instance.")}
				{request?.error && <Button size="small" onClick={() => load(baseline)}>Retry comparison</Button>}
			</div>}
			{reference && <div className="se-compare-message" role="status">
				Change from baseline · <strong>{change(elapsed(current)! - elapsed(reference)!)} elapsed</strong>
				{" · "}<strong>{change(current.executionMs! - reference.executionMs!)} execution</strong>
			</div>}
		</div>
		<p className="se-muted">Factorio profiler{current.instanceId != null ? " · Instance " + current.instanceId : ""}.
			{" "}Bars compare durations. Time outside measured work can include gaps between batches. The cause is unknown.
			{reference && " Workloads may differ."}</p>
	</section>;
}
