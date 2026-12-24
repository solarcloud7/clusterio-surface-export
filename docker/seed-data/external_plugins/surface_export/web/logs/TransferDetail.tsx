import { useEffect, useMemo, useState } from "react";
import { Alert, Button, Collapse, Descriptions, Empty, Space, Spin, Table, Tabs, Tag, Tooltip, message as antMessage } from "antd";
import { DownloadOutlined } from "@ant-design/icons";
import type { JsonObject, LogDetail, SurfaceExportPlugin, TransferSummary } from "../view-models.js";
import { buildGanttRows, buildOperationCountRows, formatBytes, formatNumeric, getErrorMessage } from "../utils.js";
import { formatMs } from "../../shared/utils.js";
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
import type { RestoreSnapshot } from "../ImportModal.js";

export default function TransferDetail({ row, detail, loading, error, queueProblem, onRetry, plugin, onRestore }: {
	row: TransferSummary; detail?: LogDetail; loading?: boolean; error?: string; onRetry?: () => void;
	/** Why no waiting transfer can start. */
	queueProblem?: FileProblemModel;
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
	const flow = useMemo(() => buildGanttRows(model.retained ? detail?.events || [] : [], model.summary as JsonObject | null), [detail, model.summary, model.retained]);
	const elapsed = model.summary?.totalDurationMs ?? duration(row, now);
	const failure = model.validation.failedStage;
	const reason = row.error || model.summary?.error || model.validation.mismatchDetails;
	const failed = ["failed", "error"].includes(model.status);
	const failureTitle = model.operation === "import" ? "Import failed" : model.operation === "export" ? "Export failed" : "Transfer failed";
	const resultMissing = row.operationType === "import" && row.status === "awaiting_completion" && row.jobObservation?.state === "unavailable";
	const canDownload = !!plugin && !!row.downloadable && !!row.exportId;
	const unavailableReason = (!row.downloadable && row.restoreUnavailableReason) || "The stored platform export is no longer available for this operation.";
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
	const overview = <>
		<div className="se-audit-cards">
			<button className={`se-audit-card se-audit-${model.entities.state}`} onClick={() => setActiveTab("entities")}>
				<span className="se-card-eyebrow">Entity audit</span><strong>{entityAuditLabel(model.entities.state)}</strong>
				<span>{model.entities.failedStage ? `Failed stage: ${model.entities.failedStage}`
					: model.entities.census === null ? "Count not recorded" : `${formatNumeric(model.entities.census, 0)} in destination count`}</span>
				<small>Structure and placement · Inspect entities →</small>
			</button>
			{(["items", "fluids"] as const).map(kind => {
			const audit = model[kind];
			const count = (value: number | null) => value === null ? "Not recorded" : formatNumeric(value, kind === "items" ? 0 : 4);
			return <button key={kind} className={`se-audit-card se-audit-${audit.state}`} onClick={() => setActiveTab(kind)}>
				<span className="se-card-eyebrow">{kind === "items" ? "Item audit" : "Fluid audit"}</span>
				<strong>{auditLabel(audit.state)}{kind === "fluids" && model.reconciled ? " · Reconciled" : ""}</strong>
				<span>{count(audit.expectedTotal)} <span className="se-muted">→</span> {count(audit.actualTotal)}</span>
				<small>{audit.types === null ? "Key count unavailable" : `${audit.types} recorded keys`} · Inspect {kind} →</small>
			</button>;
		})}</div>
		<p className="se-muted">Entity restoration and cargo checks are separate. Equal item and fluid totals do not prove that belt structure or entity state was restored.</p>
		<div className="se-section-heading"><h3>Recorded stage timings</h3><Button type="link" onClick={() => setActiveTab("timing")}>View every recorded step</Button></div>
		<TimingTable timing={model.summary?.timing as OperationTiming | undefined} rows={flow.rows} attribution={flow.attribution} compact />
	</>;
	const metrics = buildOperationCountRows(record(model.summary?.export), record(model.summary?.import));
	const technical = <>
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
			<Space wrap><Tag>{model.operation}</Tag>{model.isTest && <Tag color="gold">Intentional test</Tag>}</Space>
			<h2>{row.platformName || "Unnamed platform"}</h2><p className="se-route">{route(row)}</p>
			<Alert className="se-operation-outcome" data-testid="operation-outcome" showIcon
				type={model.tone as "info" | "success" | "warning" | "error"} message={failed ? failureTitle : model.outcome}
				description={<>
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
			<div className="se-detail-meta"><span>{terminal(row.status) ? "Duration" : "Elapsed"}: <strong>{elapsed == null ? "Not recorded" : formatMs(elapsed) || "0 ms"}</strong></span>
				<span>Started: {row.startedAt == null ? "Not recorded" : new Date(row.startedAt).toLocaleString()}</span>
				{row.completedAt != null && <span>Completed: {new Date(row.completedAt).toLocaleString()}</span>}</div>
			<Space wrap><Tooltip title={canDownload ? "Download the stored platform export" : unavailableReason}><span><Button icon={<DownloadOutlined />} disabled={!canDownload} loading={downloading} onClick={download}>Download platform</Button></span></Tooltip>
				<Tooltip title={canRestore ? "Create a new import from this snapshot" : row.restoreUnavailableReason || (canDownload ? "Restoration requires permission to transfer exports." : unavailableReason)}><span>
					<Button disabled={!canRestore} onClick={restore}>Restore from snapshot</Button>
				</span></Tooltip>
				<Button onClick={() => downloadJson(diagnosticReport(row, detail), `transfer-${row.transferId.replace(/[^\w-]+/g, "_")}.json`)}>Download diagnostic report</Button></Space>
		</header>
		{loading && !detail ? <div className="se-loading" role="status"><Spin /><p>Loading recorded evidence…</p></div> : error ?
			<Alert type="error" showIcon message="Could not load operation details" description={error} action={<Button onClick={onRetry}>Retry</Button>} /> : <>
			{detail?.detailUnreadable && <Alert type="error" showIcon message="Detailed evidence could not be read" description={detail.detailUnreadable} />}
			{detail?.detailRetained === false && !detail.detailUnreadable && <Alert type="info" showIcon message="Detailed evidence has expired" description="The operation summary remains available. Timing and cargo measurements are no longer retained; you can still download a summary report." />}
			{!detail && <Empty description="Detailed evidence is unavailable" />}
			<Tabs activeKey={activeTab} onChange={setActiveTab} items={[
				{ key: "overview", label: "Overview", children: overview },
				{ key: "timing", label: "Timing", children: <><p className="se-muted">{String(detail?.summary?.timingBoundary || "Historical controller observation; precise boundaries may be unavailable.")}</p><TimingTable timing={model.summary?.timing as OperationTiming | undefined} rows={flow.rows} attribution={flow.attribution} /></> },
				{ key: "items", label: "Items", children: <AuditTable model={model} kind="items" /> },
				{ key: "entities", label: "Entities", children: <EntityAudit model={model} /> },
				{ key: "fluids", label: "Fluids", children: <AuditTable model={model} kind="fluids" /> },
				{ key: "technical", label: "Technical details", children: technical },
			]} />
		</>}
	</section>;
}
