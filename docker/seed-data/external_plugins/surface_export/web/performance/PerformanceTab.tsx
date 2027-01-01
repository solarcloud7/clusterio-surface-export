import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Empty, Select, Spin } from "antd";
import { elapsed, type TimingRecord } from "../../shared/timing.js";
import type { LogDetail, SurfaceExportPlugin, SurfaceExportState, TransferSummary } from "../shared/view-models.js";
import { record, route, terminal } from "../logs/evidence.js";
import { useLogRequests } from "../logs/useLogRequests.js";
import { Reading } from "../logs/StageProfile.js";
import { batchEvidence, change, comparePhases, measurements, outside, phases, stageKey, stageName, type Comparison } from "../logs/profile.js";
import { timingMs as ms } from "../logs/MeasuredTiming.js";
import TimingTable from "../logs/TimingTable.js";
import "../logs/style.css";
import "./style.css";

type Pair = { a?: string; b: string };
const kind = (r: TransferSummary) => r.operationType ?? "transfer";
const label = (r: TransferSummary) => [r.platformName || "Unnamed platform",
	r.startedAt != null && new Date(r.startedAt).toLocaleString(), kind(r), r.status, r.transferId].filter(Boolean).join(" · ");

function initialPair(rows: TransferSummary[]): Pair | undefined {
	const b = rows.find(r => r.status === "completed") ?? rows[0];
	if (!b) return;
	const a = rows.find(r => r !== b && kind(r) === kind(b) && r.status === b.status
		&& r.sourceInstanceId === b.sourceInstanceId && r.targetInstanceId === b.targetInstanceId);
	return { a: a?.transferId, b: b.transferId };
}

function Context({ row, detail }: { row: TransferSummary; detail?: LogDetail }) {
	const count = record(detail?.summary?.validation).entityCount;
	const longestWait = measurements(detail).filter(r => r.owner === "controller" && r.kind === "wait" && r.status === "completed"
		&& !r.error && elapsed(r) !== null).sort((x, y) => elapsed(y)! - elapsed(x)!)[0];
	return <div className="se-run-hint">
		<span>{route(row)} · {row.status}</span>
		{typeof row.observedDurationMs === "number" && <span>Controller observation · {ms(row.observedDurationMs)}</span>}
		{longestWait && <span>Longest controller wait · {longestWait.stage} · {ms(elapsed(longestWait))}</span>}
		{typeof count === "number" && <span>{count.toLocaleString()} entities counted at destination</span>}
	</div>;
}

function delta(n: number | null) {
	return n === null ? "Unknown" : change(n);
}

function explain({ work, other, span }: Comparison) {
	if (work === null || other === null || span === null) return "Execution exceeded elapsed time in a reading. The remainder cannot be compared.";
	if (work * other < 0) {
		return "The two changes offset each other. Measured execution changed by " + change(work)
			+ " and time outside measured work changed by " + change(other) + ".";
	}
	if (span === 0) return "Neither measured execution nor other elapsed time changed.";
	const remainder = Math.abs(other) > Math.abs(work);
	const share = 100 * Math.abs(remainder ? other : work) / Math.abs(span);
	return "Of the " + ms(Math.abs(span)) + (span > 0 ? " increase, " : " decrease, ")
		+ ms(Math.abs(remainder ? other : work)) + " (" + share.toFixed(1) + "%) was "
		+ (remainder ? "outside measured execution." : "in measured execution.");
}

function Breakdown({ comparison, baseline, current }: { comparison: Comparison; baseline?: LogDetail; current: LogDetail }) {
	const { a, b, span, work, other, ticks } = comparison;
	const scale = Math.max(elapsed(b)!, a ? elapsed(a)! : 0);
	const title = b.stage === "inventories" && b.owner === "destination-lua" ? "Inventory restoration"
		: b.stage[0].toUpperCase() + b.stage.slice(1).replaceAll("_", " ");
	return <div className="se-breakdown">
		<div className="se-section-heading">
			<div><h2>{title}</h2>
				<div className="se-muted">Factorio LuaProfiler · {b.owner.replace("-lua", " Lua")} · Instance {b.instanceId ?? "unknown"}</div></div>
			{a && <span className="se-execution">B − A</span>}
		</div>
		{a && <div className="se-deltas" aria-label="Change from baseline">
			<span>Elapsed change<strong>{delta(span)}</strong></span>
			<span>Execution change<strong>{delta(work)}</strong></span>
			<span>Other elapsed change<strong>{delta(other)}</strong></span>
			<span>Tick difference<strong>{ticks == null ? "Unknown" : (ticks > 0 ? "+" : "") + ticks}</strong></span>
		</div>}
		<div className="se-profile-chart">
			{a && <Reading title="A · Baseline" reading={a} scale={scale} />}
			<Reading title="B · Comparison" reading={b} scale={scale} />
		</div>
		<p className="se-muted">Bars share a duration scale. Segments show amounts of time, not when work ran.</p>
		{a && <div className="se-interpret" role="status">
			<strong>{ticks == null ? "Tick comparison unavailable" : ticks !== 0 ? "Different tick counts"
				: span === 0 ? "Same tick count and elapsed time" : "Same tick count, different elapsed time"}</strong>
			{explain(comparison)} Tick intervals count simulation steps. Their real duration can vary.
			Other elapsed time can include gaps between batches. The cause is unknown and workloads may differ.
		</div>}
		{!a && baseline && <p role="status">{comparison.ambiguous ? "Several baseline stages match. No comparison was made."
			: "No matching baseline measurement for this stage, role and instance."}</p>}
		<div className="se-samples">
			{a && <div><b>A</b> {batchEvidence(a, baseline)}</div>}
			<div><b>B</b> {batchEvidence(b, current)}</div>
		</div>
		<details><summary>How to read these measurements</summary>
			<p>Elapsed is the end minus the start on one clock. Execution is the accumulated time inside instrumented batches.
				The remainder is calculated by subtraction. The controller can start observing after the source export. Its duration may exclude earlier work. A batch can begin and end in one tick and still take milliseconds.
				Multiple batches can run in the same tick. Changes use the original readings before rounding.</p>
			<p>For future samples, open Profiling settings and enable Individual batch timings on the relevant servers. Up to 2,000 batches per job can be recorded.</p>
		</details>
	</div>;
}

function StageList({ rows, selected, choose }: { rows: Comparison[]; selected: Comparison; choose: (r: TimingRecord) => void }) {
	const [order, setOrder] = useState("elapsed");
	const [expanded, setExpanded] = useState(false);
	const score = (r: Comparison) => order === "execution" ? r.b.executionMs! : order === "outside" ? outside(r.b) ?? -1
		: order === "equal" ? Math.abs(r.span!) : elapsed(r.b)!;
	const ranked = rows.filter(r => order !== "equal" || r.ticks === 0).sort((x, y) => score(y) - score(x));
	return <section className="se-stage-list">
		<div className="se-section-heading">
			<h3>Where time went · B</h3>
			<Select aria-label="Rank stages by" value={order} onChange={value => { setOrder(value); setExpanded(false); }} options={[
				{ value: "elapsed", label: "Longest elapsed" }, { value: "execution", label: "Most execution" },
				{ value: "outside", label: "Most other elapsed time" }, { value: "equal", label: "Same ticks · largest change" },
			]} />
		</div>
		<p className="se-muted">Completed Lua stages with measured work. Select a row to inspect it. Stages can overlap, so their times cannot be added.</p>
		{!ranked.length ? <p>No comparable stages with equal recorded tick intervals.</p> : <>
			<div className="se-stage-scroll">
				<div className="se-rank-grid se-rank-head"><span>Stage</span><span>Elapsed</span><span>Execution</span><span>Other</span><span>Δ elapsed</span></div>
				{ranked.slice(0, expanded ? undefined : 6).map(r =>
					<button type="button" className="se-rank-grid" key={stageKey(r.b)} aria-pressed={r === selected}
						onClick={() => choose(r.b)}>
						<span>{stageName(r.b)}{r.b.parent && <small>Within {r.b.parent.replaceAll("_", " ")}</small>}</span>
						<span data-label="Elapsed">{ms(elapsed(r.b))}</span><span data-label="Execution" className="se-execution">{ms(r.b.executionMs)}</span>
						<span data-label="Other">{ms(outside(r.b))}</span><span data-label="Δ elapsed">{r.span == null ? "—" : change(r.span)}</span>
					</button>)}
			</div>
			{ranked.length > 6 && <Button type="link" onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : "Show all " + ranked.length + " stages"}</Button>}
		</>}
	</section>;
}

function Clocks({ title, detail }: { title: string; detail: LogDetail }) {
	const [open, setOpen] = useState(false);
	const records = measurements(detail);
	if (!records.length) return null;
	return <details className="se-clocks" onToggle={e => setOpen(e.currentTarget.open)}>
		<summary>{title} · All recorded steps by clock</summary>
		{open && <><p>{String(detail.summary?.timingBoundary || "Controller observation boundaries unavailable.")}</p>
			<TimingTable rows={[]} timing={{ v: 1, records }} /></>}
	</details>;
}

export default function PerformanceTab({ plugin, state, active, onSettings }: {
	plugin: SurfaceExportPlugin; state: SurfaceExportState; active: boolean; onSettings: () => void;
}) {
	const rows = useMemo(() => state.transferSummaries.filter(r => terminal(r.status))
		.sort((x, y) => (y.startedAt ?? 0) - (x.startedAt ?? 0) || x.transferId.localeCompare(y.transferId)), [state.transferSummaries]);
	const [pair, setPair] = useState<Pair>();
	const [choice, setChoice] = useState<string>();
	const panel = useRef<HTMLDivElement>(null);
	const { requests, load } = useLogRequests(plugin);
	const live = state.liveStatus === "live";
	const a = rows.find(r => r.transferId === pair?.a), b = rows.find(r => r.transferId === pair?.b);
	useEffect(() => {
		if (active && !pair && rows.length) setPair(initialPair(rows));
	}, [active, pair, rows]);
	const aId = a?.transferId, bId = b?.transferId;
	useEffect(() => { if (active && live && aId) load(aId); }, [active, live, aId, plugin]);
	useEffect(() => { if (active && live && bId) load(bId); }, [active, live, bId, plugin]);
	const read = (id?: string) => {
		if (!id) return;
		const request = requests[id];
		if (live && (!request || request.loading || request.error)) return;
		const detail = state.logDetails[id];
		if (detail?.detailRetained !== false && !detail?.detailUnreadable) return detail;
	};
	const baseline = read(aId), current = read(bId);
	const comparisons = useMemo(() => comparePhases(phases(current), phases(baseline)), [current, baseline]);
	const sameTicks = comparisons.filter(r => r.ticks === 0).sort((x, y) => Math.abs(y.span!) - Math.abs(x.span!));
	const selected = choice ? comparisons.find(r => stageKey(r.b) === choice) : sameTicks[0] ?? comparisons[0];
	const changePair = (next?: Pair, stage?: TimingRecord) => {
		setPair(next);
		setChoice(stage && stageKey(stage));
	};
	const picker = (side: "a" | "b") => {
		const first = side === "a";
		const row = first ? a : b, id = pair?.[side], detail = first ? baseline : current;
		const request = id ? requests[id] : undefined;
		const title = first ? "Baseline · A" : "Comparison · B";
		const issue = !id ? undefined : !row ? "Operation no longer in history."
			: live && (!request || request.loading) ? <Spin size="small" aria-label="Loading measurements" />
			: live && request?.error ? <>{request.error} <Button size="small" onClick={() => load(id)}>Retry {side.toUpperCase()}</Button></>
			: state.logDetails[id]?.detailUnreadable ? "Detailed evidence could not be read."
			: state.logDetails[id]?.detailRetained === false ? "Detailed evidence expired."
			: !detail ? "Details unavailable." : !phases(detail).length ? "No completed Lua stages with both timings." : undefined;
		return <div>
			<label>{title}
				<Select aria-label={title} showSearch optionFilterProp="label" allowClear={first}
					placeholder={first ? "Choose a baseline" : "Choose an operation"} value={row?.transferId}
					options={rows.filter(t => !first || !b || kind(t) === kind(b)).map(t => ({
						label: label(t), value: t.transferId, disabled: t.transferId === (first ? bId : aId),
					}))} onChange={value => {
						if (first && pair) changePair({ ...pair, a: value }, selected?.b);
						else if (!first) {
							const next = rows.find(t => t.transferId === value);
							if (next) changePair({ a: a && kind(a) === kind(next) ? aId : undefined, b: value });
						}
					}} />
			</label>
			{row && <Context row={row} detail={detail} />}
			{issue && <div role="status" className="se-record-issue">{issue}</div>}
		</div>;
	};
	const pending = [aId, bId].some(id => id && live && (!requests[id] || requests[id].loading));
	return <div className="se-logs se-performance">
		<div className="se-logs-heading">
			<div><h2>Performance</h2><p className="se-muted">Compare measured stage durations and see where time went.</p></div>
			<Button onClick={onSettings}>Profiling settings</Button>
		</div>
		{!live && <Alert type="warning" showIcon message="Live updates unavailable. Cached measurements may be out of date." />}
		{state.treeError && <Alert type="error" message="Could not refresh history" description={state.treeError} />}
		{!rows.length ? state.loadingTree ? <Spin /> : <Empty description="No finished operations in the loaded history" /> :
			<div className="se-logs-layout">
				<aside className="se-history">
					<div className="se-history-controls">
						<h3>Compare records</h3>
						{picker("a")}{picker("b")}
						<div className="se-history-title">
							<Button type="link" disabled={!aId || !bId} onClick={() => bId && aId && changePair({ a: bId, b: aId }, selected?.a)}>Swap records</Button>
							<Button type="link" onClick={() => changePair(initialPair(rows))}>Reset</Button>
						</div>
					</div>
					<div className="se-stage-picker">
						<label>Measured stage
							<Select aria-label="Measured stage" showSearch optionFilterProp="label" allowClear
								placeholder="Choose a measured stage" value={selected && stageKey(selected.b)} onChange={setChoice}
								options={comparisons.map(({ b: r }) => ({ value: stageKey(r), label: stageName(r) + " · " + ms(elapsed(r))
									+ (comparisons.some(other => other.b !== r && stageName(other.b) === stageName(r)) ? " · " + r.jobId : "") }))} />
						</label>
						{!choice && selected && <p>{sameTicks.length ? "Showing the largest elapsed change among " + sameTicks.length + " stages with equal tick counts."
							: "Showing the longest measured Lua stage in B."}</p>}
						<p>Only the same stage and role on the same instance are compared. Choose B first to change the operation type.</p>
						<p>Controller observation can start after export. Its waits can overlap work in Factorio.</p>
					</div>
				</aside>
				<div className="se-detail-panel" ref={panel}>
					{pending ? <div className="se-loading" role="status">Loading measurements…</div>
						: selected && current ? <Breakdown comparison={selected} current={current} baseline={baseline} />
						: <Empty description={choice ? "Selected stage unavailable. Clear the stage or reset." : "Choose a comparison with recorded Lua measurements."} />}
					{!pending && selected && <StageList rows={comparisons} selected={selected} choose={r => {
						setChoice(stageKey(r));
						panel.current?.scrollIntoView?.({ block: "start" });
					}} />}
					{baseline && <Clocks key={aId} title="A" detail={baseline} />}
					{current && <Clocks key={bId} title="B" detail={current} />}
				</div>
			</div>}
	</div>;
}
