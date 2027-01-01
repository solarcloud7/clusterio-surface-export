import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Alert, Button, Collapse, Descriptions, Empty, Spin, Table, Tag, Tooltip, message as antMessage } from "antd";
import { DownloadOutlined, RocketOutlined, RightOutlined } from "@ant-design/icons";
import type { JsonObject, LogDetail, SurfaceExportPlugin, TransferSummary } from "../shared/view-models.js";
import { buildGanttRows, buildOperationCountRows, formatBytes, formatNumeric, getErrorMessage } from "../shared/utils.js";
import { formatMs } from "../../shared/utils.js";
import { hasFailed } from "../../shared/operation-lifecycle.js";
import { diagnosticReport, downloadJson, duration, evidence, record, route, terminal } from "./evidence.js";
import AuditTable, { auditLabel } from "./AuditTable.js";
import TimingTable from "./TimingTable.js";
import EntityAudit, { entityAuditLabel } from "./EntityAudit.js";
import CloseUpload from "./CloseUpload.js";
import RestoreComparison from "./RestoreComparison.js";
import type { OperationTiming } from "../../shared/timing.js";
import { useAccount } from "@clusterio/web_ui";
import { PERMISSIONS } from "../../messages.js";
import type { FileProblemModel } from "../../shared/dto.js";
import type { RestoreSnapshot } from "../shared/ImportModal.js";

export default function TransferDetail({ row, detail, loading, error, queueProblem, onRetry, plugin, onRestore, profile }: {
	row: TransferSummary; detail?: LogDetail; loading?: boolean; error?: string; onRetry?: () => void;
	/** Why no waiting transfer can start. */
	queueProblem?: FileProblemModel;
	profile?: ReactNode;
	plugin?: SurfaceExportPlugin;
	onRestore?: (snapshot: RestoreSnapshot) => void;
}) {
	const account = useAccount();
	const [activeTab, setActiveTab] = useState("overview"), [downloading, setDownloading] = useState(false);
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		if (terminal(row.status)) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [row.status]);
	const model = useMemo(() => evidence(row, detail), [row, detail]);
	const flow = useMemo(() => activeTab !== "timing" ? null : buildGanttRows(model.retained ? detail?.events || [] : [], model.summary as JsonObject | null), [activeTab, detail, model.summary, model.retained]);
	const elapsed = row.observedDurationMs === undefined ? model.summary?.totalDurationMs ?? duration(row, now) : duration(row, now);
	const boundary = model.retained ? detail?.summary?.timingBoundary : undefined;
	const restoreImport = model.operation === "import" && row.transferId.startsWith("restore:");
	const failure = model.validation.failedStage;
	const reason = row.error || model.summary?.error || model.validation.mismatchDetails;
	const failed = hasFailed(model.status) && model.status !== "cleanup_failed";
	const failureTitle = model.operation === "import" ? "Import failed" : model.operation === "export" ? "Export failed" : "Transfer failed";
	const resultMissing = row.operationType === "import" && row.status === "awaiting_completion" && row.jobObservation?.state === "unavailable";
	const canDownload = !!plugin && !!row.downloadable && !!row.exportId;
	const unavailableReason = (!row.downloadable && row.restoreUnavailableReason) || "No downloadable platform snapshot is available for this operation.";
	const download = async () => {
		if (!canDownload || !plugin || !row.exportId) return;
		setDownloading(true);
		try {
			const response = await plugin.getStoredExport(row.exportId);
			if (!response.success) throw new Error(String(response.error || "Download failed"));
			downloadJson(response.exportData, `${String(row.platformName || "platform").replace(/[^\w-]+/g, "_")}.json`);
		} catch (err) { antMessage.error(getErrorMessage(err, "Download failed")); }
		finally { setDownloading(false); }
	};
	const canRestore = canDownload && row.restorable === true && !!onRestore && account.hasPermission(PERMISSIONS.TRANSFER_EXPORTS);
	const restore = () => {
		if (!canRestore || !plugin || !row.exportId || !onRestore) return;
		onRestore({exportId: row.exportId, timestamp: row.snapshotTimestamp ?? null, platformName: row.platformName || "Unnamed platform"});
	};
	const confirmedArrival = model.operation === "transfer" && model.status === "completed"
		&& model.retained && detail?.events.some(event => event.eventType === "transfer_completed");
	const exported = model.operation === "export";
	const label = { entities: "Entities", items: "Items", fluids: "Fluids" };
	const overview = <>
		<div className="se-section-heading"><h3>{exported ? "Recorded contents" : "Preservation checks"}</h3>
			<span className="se-muted">{exported ? "Source" : restoreImport ? "Snapshot → Import" : model.operation === "import" ? "File → Import" : "Original → Arrival"}</span>
		</div>
		<div className="se-checks">
			{(["entities", "items", "fluids"] as const).map(kind => {
				const audit = model[kind];
				const count = (n: number | null) => n == null ? "Not recorded" : formatNumeric(n, kind === "fluids" ? 4 : 0);
				const summary = "census" in audit
					? exported ? "No destination" : audit.failedStage ? `Failed stage: ${audit.failedStage}`
						: audit.census == null ? "Count not recorded" : `${count(audit.census)} counted at destination`
					: exported ? count(audit.expectedTotal) : `${count(audit.expectedTotal)} → ${count(audit.actualTotal)}`;
				const verdict = kind === "entities" ? entityAuditLabel(audit.state)
					: auditLabel(audit.state) + (kind === "fluids" && model.reconciled ? " · Reconciled" : "");
				return <button type="button" key={kind} className={`se-check se-audit-${audit.state}`} onClick={() => setActiveTab(kind)}>
					<strong>{label[kind]}</strong><span className="se-count">{summary}</span>
					<span className="se-check-state">{verdict}<RightOutlined /></span>
				</button>;
			})}
		</div>
		<p className="se-explainer"><strong>What these checks cover</strong>{exported ? "An export records a snapshot. No destination was checked."
			: "Item and fluid checks compare cargo. Equal totals alone cannot confirm entity placement, settings or wiring. Select a check to see its evidence."}</p>
		<div className="se-overview-actions">
			<Button onClick={() => setActiveTab("timing")}>View recorded timings</Button>
			<Button onClick={() => setActiveTab("files")}>{canDownload ? "View snapshot" : "View file options"}</Button>
		</div>
	</>;
	const files = <div className="se-files">
		<section>
			<h3>Platform snapshot</h3>
			<p className="se-muted">{canDownload ? "Download the platform JSON for a later import. Restoring creates a separate copy." : unavailableReason}</p>
			{canDownload && !canRestore && row.restoreUnavailableReason && <p>{row.restoreUnavailableReason}</p>}
			{canDownload && <p>{row.artifactSizeBytes == null ? "Size not recorded" : formatBytes(row.artifactSizeBytes)}
				{row.snapshotTimestamp != null && <> · Saved {new Date(row.snapshotTimestamp).toLocaleString()}</>}</p>}
			<div className="se-file-actions"><Tooltip title={canDownload ? "Download the stored platform export" : unavailableReason}><span><Button icon={<DownloadOutlined />} disabled={!canDownload} loading={downloading} onClick={download}>Download platform</Button></span></Tooltip>
				<Tooltip title={canRestore ? "Create a new import from this snapshot" : row.restoreUnavailableReason || (canDownload ? "Restoration requires permission to transfer exports." : unavailableReason)}><span>
					<Button disabled={!canRestore} onClick={restore}>Restore from snapshot</Button>
				</span></Tooltip>
			</div>
		</section>
		<section>
			<h3>Diagnostic report</h3>
			<p className="se-muted">{detail && model.retained ? "Operation summary, recorded checks and events." : "Only the available summary will be included."} This file cannot restore a platform.</p>
			<Button onClick={() => downloadJson(diagnosticReport(row, detail), `transfer-${row.transferId.replace(/[^\w-]+/g, "_")}.json`)}>Download diagnostic report</Button>
		</section>
	</div>;
	const metrics = buildOperationCountRows(record(model.summary?.export), record(model.summary?.import));
	const technical = activeTab === "technical" && <>
		<Descriptions size="small" column={1} bordered items={[
			{ key: "id", label: "Operation ID", children: row.transferId },
			{ key: "size", label: "Stored export size", children: row.artifactSizeBytes == null ? "Not recorded" : formatBytes(row.artifactSizeBytes) },
			{ key: "retention", label: "Detail retention", children: !detail ? "Unavailable" : model.retained ? "Retained" : detail.detailUnreadable ? "Could not be read; summary only" : "Expired; summary only" },
		]} />
		{model.validation.inventoryOverflowLosses != null && <Alert type="warning" message="Inventory overflow exclusions recorded" description="The audit may exclude items recorded as overflow loss. Inspect the validation evidence below for exact quantities and affected entities." />}
		{record(model.validation.failureBlackBox).file != null && <p>Server diagnostic reference: <code>{String(record(model.validation.failureBlackBox).file)}</code>. This reference is not a downloadable browser file.</p>}
		{metrics.length > 0 && <Table size="small" pagination={false} rowKey="key" dataSource={metrics} columns={[
			{ title: "Operation metric", dataIndex: "metric", key: "metric" }, { title: "Value", dataIndex: "value", key: "value" },
		]} />}
		<Collapse items={[
			{ key: "validation", label: "Validation evidence and entity breakdown", children: <pre>{JSON.stringify(model.validation, null, 2)}</pre> },
			{ key: "summary", label: "Recorded summary and metrics", children: <pre>{JSON.stringify(detail?.summary ?? null, null, 2)}</pre> },
			{ key: "events", label: `Event history (${detail?.events.length || 0})`, children: <pre>{JSON.stringify(detail?.events ?? [], null, 2)}</pre> },
		]} />
	</>;
	return <section className="se-transfer-detail" data-testid="transfer-detail" aria-label="Selected operation">
		<header className="se-detail-header">
			<div className="se-identity">
				<span className="se-ship" aria-hidden="true"><RocketOutlined /></span>
				<div><span className="se-kind">{restoreImport ? "Restore" : model.operation}</span> {model.isTest && <Tag color="gold">Intentional test</Tag>}
					<h2>{row.platformName || "Unnamed platform"}</h2><p className="se-route">{route(row)}</p>
				</div>
			</div>
			<Alert className="se-operation-outcome" data-testid="operation-outcome" showIcon
				type={model.tone as "info" | "success" | "warning" | "error"} message={failed ? failureTitle : model.outcome}
				description={<>
					{confirmedArrival && <div>The controller confirmed source deletion and destination activation.</div>}
					{!terminal(row.status) && row.jobObservation && <div role="status" data-testid="job-observation">
						<strong>{row.jobObservation.message}</strong>
						{row.jobObservation.phase && <span> · {row.jobObservation.phase}</span>}
						{row.jobObservation.observedTick != null && <div className="se-muted">Observed at simulation tick {row.jobObservation.observedTick}.</div>}
					</div>}
					{resultMissing && plugin && <CloseUpload row={row} plugin={plugin} />}
					{row.status === "queued" && row.queueReason && <div role="status" data-testid="queue-reason">{row.queueReason}</div>}
					{row.status === "queued" && queueProblem && <div role="status" data-testid="queue-problem">
						<strong>This transfer cannot leave the queue. {queueProblem.title}.</strong> {queueProblem.description}
					</div>}
					{failure != null && <div className="se-outcome-stage">Failed stage: <strong>{String(failure)}</strong></div>}
					{reason && <div>{String(reason)}</div>}
					<RestoreComparison report={model.validation.restoreReport} />
					{row.arrivalWarnings?.length ? <div data-testid="arrival-warnings">This could not be put back after the arrival:
						<ul className="se-outcome-list">{row.arrivalWarnings.map(({ code, text }) => <li key={`${code}:${text}`}>{text}</li>)}</ul></div> : null}
					{model.entities.failure && <Button className="se-outcome-inspect" size="small" onClick={() => setActiveTab("entities")}>Inspect entity evidence</Button>}
					{(model.recoveryText || failed) && <div className="se-outcome-recovery">
						<span className="se-card-eyebrow">Recovery</span><strong>{model.recoveryText || "Recovery not confirmed"}</strong>
						<span className="se-muted">Audit evidence below describes the destination attempt, before recovery.</span>
					</div>}
					{model.status === "cleanup_failed" && <div>Inspect recorded events for arrival, discard, and cleanup outcomes.</div>}
				</>} />
			<div className="se-detail-meta"><span className="se-elapsed">{terminal(row.status) ? "Duration" : "Elapsed"}: <strong>{elapsed != null && elapsed >= 0 ? formatMs(elapsed) || "Not recorded" : "Not recorded"}</strong>{elapsed != null && " · Controller"}</span>
				<span>Started: {row.startedAt == null ? "Not recorded" : new Date(row.startedAt).toLocaleString()}</span>
				{row.completedAt != null && <span>Completed: {new Date(row.completedAt).toLocaleString()}</span>}</div>
			{typeof boundary === "string" && boundary && <div className="se-boundary">{boundary}</div>}
		</header>
		<nav className="se-report-nav" aria-label="Transaction report">
			{[["overview", "Overview"], ["timing", "Timing"], ["files", "Files & recovery"], ["technical", "Diagnostics"]].map(([key, title]) =>
				<button type="button" key={key} aria-pressed={activeTab === key || (key === "overview" && Object.hasOwn(label, activeTab))}
					onClick={() => setActiveTab(key)}>{title}</button>)}
		</nav>
		<div className="se-report-body">
			{loading && !detail ? <div className="se-loading" role="status"><Spin /><p>Loading recorded evidence…</p></div> : error ?
				<Alert type="error" showIcon message="Could not load operation details" description={error} action={<Button onClick={onRetry}>Retry</Button>} /> : <>
				{detail?.detailUnreadable && <Alert type="error" showIcon message="Detailed evidence could not be read" description={detail.detailUnreadable} />}
				{detail?.detailRetained === false && !detail.detailUnreadable && <Alert type="info" showIcon message="Detailed evidence has expired" description="The operation summary remains available. Timing and cargo measurements are no longer retained; you can still download a summary report." />}
				{!detail && activeTab !== "files" && <Empty description="Detailed evidence is unavailable" />}
				{Object.hasOwn(label, activeTab) && <Button type="link" className="se-back" onClick={() => setActiveTab("overview")}>← All checks</Button>}
				{activeTab === "overview" && overview}
				{activeTab === "timing" && flow && <>
					{profile}
					<h3>Recorded steps</h3>
					{!boundary && <p className="se-muted">Historical controller observation. Precise boundaries may be unavailable.</p>}
					<TimingTable timing={model.summary?.timing as OperationTiming | undefined} rows={flow.rows} attribution={flow.attribution} />
				</>}
				{activeTab === "entities" && <EntityAudit model={model} />}
				{(activeTab === "items" || activeTab === "fluids") && <AuditTable model={model} kind={activeTab} />}
				{technical}
			</>}
			{activeTab === "files" && files}
		</div>
	</section>;
}
