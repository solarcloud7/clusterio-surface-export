import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Empty, Input, Pagination, Select, Spin, Tag } from "antd";
import { useAccount } from "@clusterio/web_ui";
import { PERMISSIONS } from "../messages.js";
import { SearchOutlined, UploadOutlined } from "@ant-design/icons";
import type { SurfaceExportPlugin, SurfaceExportState } from "./view-models.js";
import { getErrorMessage, statusColor } from "./utils.js";
import { formatMs } from "../shared/utils.js";
import { completionWarning, duration, matchesOutcome, route, statusLabel } from "./logs/evidence.js";
import StageProfile from "./logs/StageProfile.js";
import TransferDetail from "./logs/TransferDetail.js";
import ImportModal, { type RestoreSnapshot } from "./ImportModal.js";
import "./logs/style.css";

export default function TransactionLogsTab({ plugin, state, onOpenImport }: {
	plugin: SurfaceExportPlugin; state: SurfaceExportState; onOpenImport?: () => void;
}) {
	const canImport = useAccount().hasPermission(PERMISSIONS.TRANSFER_EXPORTS) === true;
	const [selected, setSelected] = useState<string | null>(() => new URLSearchParams(window.location.search).get("transfer"));
	const [restore, setRestore] = useState<RestoreSnapshot | null>(null);
	const [search, setSearch] = useState(""), [outcome, setOutcome] = useState("all"), [operation, setOperation] = useState("all");
	const [platform, setPlatform] = useState<string | null>(() => new URLSearchParams(window.location.search).get("platform") || null);
	const [page, setPage] = useState(1);
	const [requests, setRequests] = useState<Record<string, { loading: boolean; error?: string }>>({});
	const generations = useRef(new Map<string, number>());
	const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
	useEffect(() => () => { timers.current.forEach(clearTimeout); generations.current.clear(); }, []);
	const load = (id: string) => {
		const generation = (generations.current.get(id) || 0) + 1;
		generations.current.set(id, generation);
		setRequests(prev => ({ ...prev, [id]: { loading: true } }));
		let expired = false;
		const timer = setTimeout(() => {
			expired = true;
			if (generations.current.get(id) !== generation) return;
			setRequests(prev => ({ ...prev, [id]: { loading: false, error: "The request timed out. Check the connection and retry." } }));
		}, 15000);
		timers.current.add(timer);
		plugin.loadTransactionLog(id).then(() => {
			if (generations.current.get(id) === generation) setRequests(prev => ({ ...prev, [id]: { loading: false } }));
		}, err => {
			if (!expired && generations.current.get(id) === generation) setRequests(prev => ({ ...prev, [id]: { loading: false, error: getErrorMessage(err, "Request failed") } }));
		}).finally(() => { clearTimeout(timer); timers.current.delete(timer); });
	};
	const sorted = useMemo(() => [...state.transferSummaries].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)
		|| a.transferId.localeCompare(b.transferId)), [state.transferSummaries]);
	useEffect(() => {
		if (!selected) return;
		const canonical = sorted.find(entry => entry.queuedRequestId === selected);
		if (canonical) setSelected(canonical.transferId);
	}, [selected, sorted]);
	const platformOptions = useMemo(() => [...new Set(sorted.map(row => row.platformName).filter((name): name is string => Boolean(name)))]
		.map(name => ({ value: name, label: name })), [sorted]);
	const filtered = useMemo(() => sorted.filter(row => matchesOutcome(row, outcome)
		&& (operation === "all" || (row.operationType || "transfer") === operation)
		&& (platform === null || row.platformName === platform)
		&& [row.platformName, row.transferId, row.sourceInstanceName, row.targetInstanceName, row.sourceInstanceId, row.targetInstanceId]
			.join(" ").toLowerCase().includes(search.trim().toLowerCase())), [sorted, search, outcome, operation, platform]);
	const selectedIndex = filtered.findIndex(entry => entry.transferId === selected);
	const currentPage = selectedIndex >= 0 ? Math.floor(selectedIndex / 10) + 1 : Math.min(page, Math.max(1, Math.ceil(filtered.length / 10)));
	const visible = filtered.slice((currentPage - 1) * 10, currentPage * 10);
	// A direct link to an unavailable operation must never open a different ship.
	const row = selected ? filtered[selectedIndex] : visible[0];
	const id = row?.transferId;
	const historyList = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const list = historyList.current;
		const item = list?.querySelector?.<HTMLElement>(".is-selected");
		if (!list || !item) return;
		// Reveal the linked or filtered row without moving the page away from the report.
		const box = list.getBoundingClientRect(), target = item.getBoundingClientRect();
		if (target.top < box.top || target.bottom > box.bottom) list.scrollTop += target.top - box.top;
		if (target.left < box.left || target.right > box.right) list.scrollLeft += target.left - box.left;
	}, [id, selectedIndex]);
	const request = id ? requests[id] : undefined;
	useEffect(() => { if (!selected && id) setSelected(id); }, [selected, id]);
	useEffect(() => { if (id && state.liveStatus === "live") load(id); }, [id, plugin, state.liveStatus]);
	const resetPage = () => { setSelected(null); setPage(1); };
	return <div className="se-logs" data-testid="transfer-logs">
		<div className="se-logs-heading">
			<div><h2>Transactions</h2><p className="se-muted">Check what arrived, what stayed behind and where time was spent.</p></div>
			{canImport && onOpenImport && <Button type="primary" icon={<UploadOutlined />} onClick={onOpenImport}>Import file or blueprint</Button>}
		</div>
		{state.liveStatus !== "live" && <Alert showIcon type="warning" message={state.liveStatus === "reconnecting" ? "Reconnecting — displayed history may be out of date" : "Live updates unavailable"} description={state.liveError || "Existing history remains available while the connection recovers."} />}
		{state.treeError && <Alert type="error" showIcon message="Could not refresh loaded history" description={state.treeError}
			action={plugin.refreshSnapshots && <Button onClick={() => void plugin.refreshSnapshots!()}>Retry history</Button>} />}
		<div className="se-logs-layout">
			<section className="se-history" aria-label="Operation history">
				<div className="se-history-controls">
					<div className="se-history-title"><h3>Recent activity</h3><small className="se-muted" role="status">{filtered.length} of {sorted.length} loaded</small></div>
					<Select aria-label="Platform filter" showSearch allowClear placeholder="All platforms" value={platform ?? undefined}
						options={platformOptions} optionFilterProp="label" data-testid="platform-filter"
						onChange={(value?: string) => { setPlatform(value ?? null); resetPage(); }} />
					<Input prefix={<SearchOutlined />} allowClear aria-label="Search loaded operations" placeholder="Platform, instance or operation ID" value={search} onChange={e => { setSearch(e.target.value); resetPage(); }} />
					<div className="se-history-filters"><Select aria-label="Outcome filter" value={outcome} onChange={value => { setOutcome(value); resetPage(); }} options={[
						{ value: "all", label: "All outcomes" }, { value: "completed", label: "Completed" }, { value: "attention", label: "Needs attention" }, { value: "active", label: "In progress" },
					]} /><Select aria-label="Operation filter" value={operation} onChange={value => { setOperation(value); resetPage(); }} options={[
						{ value: "all", label: "All operations" }, { value: "transfer", label: "Transfers" }, { value: "export", label: "Exports" }, { value: "import", label: "Imports" },
					]} /></div>
					{(search || platform || outcome !== "all" || operation !== "all") && <Button type="link" size="small" onClick={() => {
						setSearch(""); setPlatform(null); setOutcome("all"); setOperation("all"); resetPage();
					}}>Clear filters</Button>}
				</div>
				<div ref={historyList} className="se-history-list">{visible.map(entry => {
					const ms = duration(entry, Date.now());
					return <button key={entry.transferId} className={`se-history-row${entry.transferId === id ? " is-selected" : ""}`}
						onClick={() => setSelected(entry.transferId)} aria-pressed={entry.transferId === id} data-transfer-id={entry.transferId}>
						<span className="se-history-title"><strong>{entry.platformName || "Unnamed platform"}</strong>
							<time title={entry.startedAt == null ? undefined : new Date(entry.startedAt).toLocaleString()}>
								{entry.startedAt == null ? "Start unavailable" : new Date(entry.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
							</time>
						</span>
						<span className="se-history-status"><Tag color={completionWarning(entry) ? "warning" : statusColor(entry.status || "")}>{statusLabel(entry)}</Tag></span>
						<span className="se-history-route">{route(entry)}</span>
						{entry.status === "queued" && entry.queueReason && <span className="se-history-route">{entry.queueReason}</span>}
						<span className="se-history-meta"><span>{entry.operationType || "transfer"}</span><span>{formatMs(ms) || "Duration unavailable"}</span>
							{entry.startedAt != null && <span>{new Date(entry.startedAt).toLocaleDateString()}</span>}</span>
					</button>;
				})}</div>
				{!filtered.length && (state.loadingTree && !sorted.length ? <div className="se-loading" role="status"><Spin /><p>Loading recent operations…</p></div>
					: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={sorted.length ? "No operations match these filters" : "No operations loaded"} />)}
				<Pagination hideOnSinglePage size="small" current={currentPage} pageSize={10} total={filtered.length} showSizeChanger={false} onChange={value => { setSelected(null); setPage(value); }} />
			</section>
			<div className="se-detail-panel">{row ? <TransferDetail key={row.transferId} row={row}
				profile={<StageProfile row={row} state={state} load={load} requests={requests} />} detail={state.logDetails[row.transferId]} loading={state.liveStatus === "live" && (request?.loading ?? true)}
				error={request?.error} queueProblem={state.tree?.fileProblems.find(problem => problem.stopsQueue)} onRetry={() => load(row.transferId)} plugin={plugin} onRestore={setRestore} /> : <Empty description={selected ? "This operation is outside the loaded results. Select an operation from history." : "No operation selected"} />}</div>
		</div>
		{restore && <ImportModal open onClose={() => setRestore(null)} plugin={plugin} state={state} snapshot={restore} />}
	</div>;
}
