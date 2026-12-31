import React, { useContext, useEffect, useState } from "react";
import { Badge, Tabs, Tooltip, notification } from "antd";
import { WarningOutlined } from "@ant-design/icons";

import {
	ControlContext,
	PageHeader,
	PageLayout,
} from "@clusterio/web_ui";
import type { Control, WebPluginContext } from "@clusterio/web_ui";
import * as messageDefs from "../messages.js";
import PerformanceTab from "./PerformanceTab.js";
import TransactionLogsTab from "./TransactionLogsTab.js";
import GatewayCanvas from "./gateway/GatewayCanvas.js";
import ImportModal from "./ImportModal.js";
import FileProblems from "./FileProblems.js";
import RecoveryWarnings from "./RecoveryWarnings.js";
import QuarantinedPlatforms from "./QuarantinedPlatforms.js";
import { QuarantineContext, useLineageConflicts, useQuarantineKeys } from "./lineage-conflicts.js";
import { LocationIconProvider } from "./icons.js";
import SettingsTab from "./SettingsTab.js";
import type { JsonObject, LogEvent, SurfaceExportPlugin, SurfaceExportState, TransferSummary } from "./view-models.js";

import { summaryFromTransferInfo, mergeTransferSummary, getErrorMessage, getProp } from "./utils.js";
import { decideSnapshot, entriesChangedSince, freshRevisionWatermarks, isFreshRevision } from "../shared/revision-gate.js";
import { nextLiveStatus, resubscribeDelayMs, shouldRetryResubscribe } from "../shared/live-status.js";
import type { ConnectionEvent, LiveStatus, SyncOutcome } from "../shared/live-status.js";
import "./style.css";

const {
	PERMISSIONS,
	GetPlatformTreeRequest,
	GetGatewaysRequest,
	GetLocationIconRequest,
	SetGatewayLinkRequest,
	GetStoredExportRequest,
	ImportUploadedExportRequest,
	ImportBlueprintRequest,
	ExportPlatformForDownloadRequest,
	ListTransactionLogsRequest,
	GetTransactionLogRequest,
	StartPlatformTransferRequest,
	CloseUnknownUploadRequest,
	ListLineageConflictsRequest,
	ResolvePlatformLineageRequest,
	AbandonPlatformResolutionRequest,
	SetSurfaceExportSubscriptionRequest,
	SurfaceExportTreeUpdateEvent,
	SurfaceExportTransferUpdateEvent,
	SurfaceExportLogUpdateEvent,
} = messageDefs;

type ControlLike = {
	connector: { connected: boolean; on(event: ConnectionEvent, listener: () => void): unknown };
	send: (message: unknown) => Promise<unknown>;
	handle: (message: unknown, handler: (payload: unknown) => void | Promise<void>) => void;
};

function useSurfaceExportPlugin(control: Control): SurfaceExportPlugin {
	const plugin = WebPlugin.get(control);
	if (!plugin) throw new Error("The Surface Export web plugin is not loaded for this connection");
	return plugin as unknown as SurfaceExportPlugin;
}

function useSurfaceExportState(plugin: SurfaceExportPlugin) {
	const [state, setState] = useState<SurfaceExportState>(plugin.getState());

	useEffect(() => {
		function onUpdate() {
			setState(plugin.getState());
		}

		plugin.onUpdate(onUpdate);
		return () => plugin.offUpdate(onUpdate);
	}, [plugin]);

	return state;
}

const LIVE_STATUS_DISPLAY: Record<LiveStatus, { status: "success" | "processing" | "default" | "warning"; text: string; hint: string }> = {
	live: { status: "success", text: "live", hint: "Subscribed — the page updates on its own." },
	reconnecting: { status: "processing", text: "reconnecting", hint: "The controller connection dropped. Reconnecting; this page is not updating." },
	offline: { status: "default", text: "offline", hint: "The controller connection is closed. What you see is the last state received, not current." },
	degraded: { status: "warning", text: "not updating", hint: "Connected, but the live subscription failed. Retrying — what you see may be stale." },
};

function LiveStatusBadge({ state }: { state: SurfaceExportState }) {
	const display = LIVE_STATUS_DISPLAY[state.liveStatus];
	const hint = state.liveError ? `${display.hint} (${state.liveError})` : display.hint;
	return (
		<Tooltip title={hint}>
			<span data-testid="live-status" data-live-status={state.liveStatus} style={{ fontSize: 12 }}>
				<Badge status={display.status} text={display.text} />
			</span>
		</Tooltip>
	);
}

const QUARANTINE_POLL_MS = 30_000;
const CONNECTION_EVENTS: readonly ConnectionEvent[] = ["connect", "drop", "resume", "close"];

function SidebarLabel({ plugin }: { plugin: Pick<SurfaceExportPlugin, "getState" | "watchQuarantine"> }) {
	const read = () => plugin.getState().quarantine?.conflicts.length ?? 0;
	const [count, setCount] = useState(read);
	useEffect(() => plugin.watchQuarantine?.(() => setCount(read())) ?? undefined, [plugin]);
	return (
		<span data-testid="surface-export-sidebar">
			Surface Export
			{count > 0 && <Badge data-testid="surface-export-sidebar-alert" count={count} size="small" style={{ marginLeft: 8 }}
				title={`${count} quarantined platform${count === 1 ? "" : "s"} waiting for a decision`} />}
		</span>
	);
}

// The sidebar link carries no tab, so the page reopens on the tab this browser had open last.
const LAST_TAB_KEY = "surface_export.last_tab";

function lastOpenTab(): string | null {
	try {
		return window.localStorage.getItem(LAST_TAB_KEY);
	} catch (err: unknown) {
		console.warn("surface_export: could not read the last open tab; opening Gateways", err);
		return null;
	}
}

function rememberOpenTab(key: string): void {
	try {
		window.localStorage.setItem(LAST_TAB_KEY, key);
	} catch (err: unknown) {
		console.warn("surface_export: could not remember the open tab; the page will reopen on Gateways", err);
	}
}

function SurfaceExportPage() {
	const control = useContext(ControlContext);
	const plugin = useSurfaceExportPlugin(control);
	const state = useSurfaceExportState(plugin);
	const [profiling, openProfiling] = useState(0);
	const [importModalOpen, setImportModalOpen] = useState(false);
	const quarantine = useLineageConflicts(plugin, state);
	const quarantinedKeys = useQuarantineKeys(quarantine.conflicts);
	const [activeTab, setActiveTab] = useState<string>(() => {
		const t = new URLSearchParams(window.location.search).get("tab") ?? lastOpenTab();
		return t && ["logs", "performance", "gateways", "settings"].includes(t) ? t : "gateways";
	});
	function handleTabChange(key: string) {
		setActiveTab(key);
		rememberOpenTab(key);
		const params = new URLSearchParams(window.location.search);
		params.set("tab", key);
		window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
	}
	const tabItems: Array<{ key: string; label: React.ReactNode; children: React.ReactNode }> = [];
	const quarantined = state.quarantine?.conflicts.length ?? 0;
	if (state.canViewLogs !== false) {
		tabItems.push({
			key: "logs",
			label: "Transaction Logs",
			children: <TransactionLogsTab plugin={plugin} state={state} onOpenImport={() => setImportModalOpen(true)} />,
		}, {
			key: "performance",
			label: "Performance",
			children: <PerformanceTab active={activeTab === "performance"} plugin={plugin} state={state} onSettings={() => { openProfiling(n => n + 1); handleTabChange("settings"); }} />,
		});
	}
	tabItems.push({
		key: "gateways",
		label: quarantined
			? <Tooltip title={`${quarantined} quarantined platform${quarantined === 1 ? "" : "s"} waiting for a decision`}>
				<span data-testid="gateways-tab-warning">Gateways <WarningOutlined className="se-tab-warning" /> <span className="se-tab-warning">{quarantined}</span></span>
			</Tooltip>
			: "Gateways",
		children: <QuarantineContext.Provider value={quarantinedKeys}>
			<RecoveryWarnings state={state} />
			<QuarantinedPlatforms plugin={plugin} state={state} view={quarantine} />
			<GatewayCanvas plugin={plugin} state={state} onOpenImport={() => setImportModalOpen(true)} />
		</QuarantineContext.Provider>,
	});

	tabItems.push({ key: "settings", label: "Settings", children: <SettingsTab active={activeTab === "settings"} state={state} profiling={profiling}
		onPerformance={state.canViewLogs !== false ? () => handleTabChange("performance") : undefined} /> });
	const effectiveTab = tabItems.some(t => t.key === activeTab) ? activeTab : "gateways";

	useEffect(() => {
		document.body.classList.add("surface-export-page");
		return () => document.body.classList.remove("surface-export-page");
	}, []);

	return (
		<LocationIconProvider loader={plugin.getLocationIcon ? query => plugin.getLocationIcon!(query) : null}>
			<PageLayout nav={[]}>
				{}
				<PageHeader title="Surface Export" />
				<FileProblems state={state} />
				<Tabs
					activeKey={effectiveTab}
					onChange={handleTabChange}
					items={tabItems}
					tabBarExtraContent={<LiveStatusBadge state={state} />}
				/>
				<ImportModal
					open={importModalOpen}
					onClose={() => setImportModalOpen(false)}
					plugin={plugin}
					state={state}
				/>
			</PageLayout>
		</LocationIconProvider>
	);
}

export class WebPlugin {
	private static readonly instances = new WeakMap<Control, WebPlugin>();
	private readonly link: ControlLike;

	private callbacks: Array<() => void>;
	private state: SurfaceExportState;
	private resubscribeTimer: number | null = null;
	private quarantineTimer: number | null = null;
	private quarantineDenied = false;
	private announcedQuarantine = new Set<string>();
	private quarantineSeeded = false;
	private watchers: Array<() => void> = [];
	private lastConnectionEvent: ConnectionEvent | null = null;
	private resubscribeGeneration = 0;

	private constructor(control: Control) {
		this.link = control as unknown as ControlLike;
		this.callbacks = [];
		this.state = {
			quarantine: null,
			tree: null,
			loadingTree: false,
			treeError: null,
			transferSummaries: [],
			logDetails: {},
			lastTreeRevision: 0,
			lastTransferRevision: 0,
			lastLogRevision: 0,
			canViewLogs: true,
			liveStatus: "reconnecting",
			liveError: null,
		};
	}

	static async fromContext(context: WebPluginContext): Promise<WebPlugin> {
		const { control, plugin: info } = context;
		const plugin = new WebPlugin(control);
		control.hooks.pages.attach(info.name, () => plugin.pages());
		plugin.init();
		WebPlugin.instances.set(control, plugin);
		return plugin;
	}

	static get(control: Control): WebPlugin | undefined {
		return WebPlugin.instances.get(control);
	}

	private pages() {
		return [
			{
				path: "/surface-export",
				sidebarName: (<SidebarLabel plugin={this} />) as unknown as string,
				permission: PERMISSIONS.UI_VIEW,
				content: <SurfaceExportPage />,
			},
		];
	}

	private init() {
		this.link.handle(SurfaceExportTreeUpdateEvent, payload => this.handleTreeUpdate(payload as JsonObject));
		this.link.handle(SurfaceExportTransferUpdateEvent, payload => this.handleTransferUpdate(payload as JsonObject));
		this.link.handle(SurfaceExportLogUpdateEvent, payload => this.handleLogUpdate(payload as JsonObject));
		for (const event of CONNECTION_EVENTS) {
			this.link.connector.on(event, () => this.handleConnectionEvent(event));
		}
		if (this.link.connector.connected) this.handleConnectionEvent("connect");
	}

	handleConnectionEvent(event: ConnectionEvent) {
		this.lastConnectionEvent = event;
		if (event === "connect") {
			this.setState(freshRevisionWatermarks());
		}
		if (event === "connect" || event === "resume") {
			this.resubscribeUntilLive();
			this.startQuarantinePolling();
			return;
		}
		this.resubscribeGeneration += 1;
		this.clearResubscribeTimer();
		this.stopQuarantinePolling();
		this.applyLiveStatus(null, null);
	}

	private announceQuarantine(entry: { instanceId: number; platformIndex: number; platformName: string | null }) {
		const instances = [...(this.state.tree?.hosts.flatMap(host => host.instances) ?? []), ...(this.state.tree?.unassignedInstances ?? [])];
		const server = instances.find(instance => instance.instanceId === entry.instanceId)?.instanceName ?? `instance ${entry.instanceId}`;
		notification.warning({
			key: `quarantine:${entry.instanceId}:${entry.platformIndex}`,
			message: `${entry.platformName || `Platform ${entry.platformIndex}`} was quarantined`,
			description: `On ${server}. Choose which copy to keep: Surface Export > Gateways.`,
			duration: 0,
		});
	}

	private startQuarantinePolling() {
		this.stopQuarantinePolling();
		void this.refreshQuarantine();
		this.quarantineTimer = setInterval(() => {
			if (document.visibilityState === "visible") void this.refreshQuarantine();
		}, QUARANTINE_POLL_MS) as unknown as number;
	}

	private stopQuarantinePolling() {
		if (this.quarantineTimer !== null) {
			clearInterval(this.quarantineTimer);
			this.quarantineTimer = null;
		}
	}

	async refreshQuarantine(): Promise<void> {
		if (!this.link.connector.connected || this.quarantineDenied) return;
		try {
			const listing = await this.listLineageConflicts();
			const unavailable = new Set(listing.unavailable.map(entry => entry.instanceId));
			const current = new Set(listing.conflicts.map(entry => `${entry.instanceId}:${entry.platformIndex}`));
			for (const entry of listing.conflicts) {
				const key = `${entry.instanceId}:${entry.platformIndex}`;
				if (this.quarantineSeeded && !this.announcedQuarantine.has(key)) this.announceQuarantine(entry);
				this.announcedQuarantine.add(key);
			}
			for (const key of [...this.announcedQuarantine]) {
				if (!current.has(key) && !unavailable.has(Number(key.split(":")[0]))) this.announcedQuarantine.delete(key);
			}
			this.quarantineSeeded = true;
			this.setState({ quarantine: { conflicts: listing.conflicts, unavailable: listing.unavailable, error: null } });
		} catch (err: unknown) {
			if (/permission denied/i.test(getErrorMessage(err))) {
				this.quarantineDenied = true;
				this.stopQuarantinePolling();
				this.setState({ quarantine: null });
				return;
			}
			console.warn("Platform conflicts are unavailable", err);
			const previous = this.state.quarantine ?? { conflicts: [], unavailable: [] };
			this.setState({ quarantine: { ...previous, error: getErrorMessage(err, "Platform conflicts are unavailable") } });
		}
	}

	private clearResubscribeTimer() {
		if (this.resubscribeTimer !== null) {
			clearTimeout(this.resubscribeTimer);
			this.resubscribeTimer = null;
		}
	}

	applyLiveStatus(outcome: SyncOutcome | null, error: string | null) {
		const status = nextLiveStatus({
			previous: this.state.liveStatus,
			connected: this.link.connector.connected,
			lastEvent: this.lastConnectionEvent,
			outcome,
		});
		this.setState({ liveStatus: status, liveError: error });
		return status;
	}

	syncAndReport(): Promise<SyncOutcome | null> {
		return this.syncLiveState().then(
			outcome => { this.applyLiveStatus(outcome, null); return outcome; },
			(err: unknown) => {
				const message = getErrorMessage(err, "live subscription failed");
				this.applyLiveStatus("failed", message);
				console.warn(`Surface Export live updates: ${message}`);
				return null;
			},
		);
	}

	resubscribeUntilLive(attempt = 0, generation = ++this.resubscribeGeneration) {
		this.clearResubscribeTimer();
		this.syncAndReport().then(() => {
			if (generation !== this.resubscribeGeneration) {
				return;
			}
			if (!shouldRetryResubscribe(this.state.liveStatus, this.link.connector.connected)) {
				return;
			}
			const delayMs = resubscribeDelayMs(attempt);
			this.resubscribeTimer = setTimeout(() => {
				this.resubscribeTimer = null;
				this.resubscribeUntilLive(attempt + 1, generation);
			}, delayMs) as unknown as number;
		});
	}

	getState() {
		return this.state;
	}

	setState(partial: Partial<SurfaceExportState>) {
		this.state = { ...this.state, ...partial };
		for (const callback of this.callbacks) {
			callback();
		}
		for (const watcher of this.watchers) {
			watcher();
		}
	}

	watchQuarantine(callback: () => void): () => void {
		this.watchers.push(callback);
		return () => {
			const index = this.watchers.lastIndexOf(callback);
			if (index !== -1) {
				this.watchers.splice(index, 1);
			}
		};
	}

	onUpdate(callback: () => void) {
		this.callbacks.push(callback);
		this.syncAndReport();
	}

	offUpdate(callback: () => void) {
		const index = this.callbacks.lastIndexOf(callback);
		if (index !== -1) {
			this.callbacks.splice(index, 1);
		}
		this.syncAndReport();
	}

	async syncLiveState(): Promise<SyncOutcome> {
		const shouldEnable = this.callbacks.length > 0;
		if (!this.link.connector.connected) {
			return "skipped";
		}
		const trySubscribe = (logs: boolean) => this.link.send(new SetSurfaceExportSubscriptionRequest({
			tree: shouldEnable,
			transfers: shouldEnable,
			logs,
			transferId: null,
		}));
		let logsEnabled = shouldEnable && this.state.canViewLogs !== false;
		try {
			await trySubscribe(logsEnabled);
		} catch (err: unknown) {
			if (logsEnabled && /permission denied/i.test(getErrorMessage(err))) {
				logsEnabled = false;
				this.setState({ canViewLogs: false });
				await trySubscribe(false);
			} else {
				throw err;
			}
		}

		if (shouldEnable) {
			await this.refreshSnapshots();
			return "subscribed";
		}
		return "unsubscribed";
	}

	async refreshSnapshots() {
		this.setState({ loadingTree: true, treeError: null });
		const summariesBeforeFetch = new Map(this.state.transferSummaries.map(summary => [summary.transferId, summary]));
		try {
			const treeResponse = await this.link.send(new GetPlatformTreeRequest({ forceName: "player" })) as JsonObject;
			let transferSummaries = this.state.transferSummaries;
			if (this.state.canViewLogs !== false) {
				try {
					const logSummaries = await this.link.send(new ListTransactionLogsRequest({ limit: 100 }));
					transferSummaries = Array.isArray(logSummaries)
						? [...logSummaries].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
						: [];
					for (const pushed of entriesChangedSince(summariesBeforeFetch, this.state.transferSummaries)) {
						transferSummaries = mergeTransferSummary(transferSummaries, pushed);
					}
				} catch (err: unknown) {
					if (/permission denied/i.test(getErrorMessage(err))) {
						this.setState({ canViewLogs: false });
						transferSummaries = [];
					} else {
						throw err;
					}
				}
			}

			const snapshotRevision = Number(getProp<number>(treeResponse, "revision", NaN));
			const snapshot = decideSnapshot(snapshotRevision, this.state.lastTreeRevision);
			const snapshotState = snapshot.apply
				? {
					tree: {
						forceName: String(getProp(treeResponse, "forceName", "player")),
						hosts: getProp(treeResponse, "hosts", []) as NonNullable<SurfaceExportState["tree"]>["hosts"],
						unassignedInstances: getProp(treeResponse, "unassignedInstances", []) as NonNullable<SurfaceExportState["tree"]>["unassignedInstances"],
						fileProblems: getProp(treeResponse, "fileProblems", []) as NonNullable<SurfaceExportState["tree"]>["fileProblems"],
						revision: snapshot.watermark ?? 0,
						generatedAt: Number(getProp(treeResponse, "generatedAt", Date.now())),
					},
					...(snapshot.watermark !== null ? { lastTreeRevision: snapshot.watermark } : {}),
				}
				: {};

			this.setState({
				...snapshotState,
				transferSummaries,
				loadingTree: false,
				treeError: null,
			});
		} catch (err: unknown) {
			console.error("Failed to refresh Surface Export state", err);
			this.setState({
				loadingTree: false,
				treeError: getErrorMessage(err, "Failed to refresh Surface Export state"),
			});
		}
	}

	async getGatewayLinks() {
		return this.link.send(new GetGatewaysRequest()) as Promise<messageDefs.GatewayListingResponse>;
	}

	async getLocationIcon(payload: { name: string; instanceId?: number | null; modPackId?: number | null }) {
		return this.link.send(new GetLocationIconRequest(payload)) as Promise<messageDefs.LocationIconResponse>;
	}

	async setGatewayLinks(payload: { link: messageDefs.GatewayLinkPair[]; unlink: messageDefs.GatewayLinkPair[] }) {
		return this.link.send(new SetGatewayLinkRequest(payload)) as Promise<messageDefs.SimpleResponse>;
	}

	async getStoredExport(exportId: string) {
		return this.link.send(new GetStoredExportRequest({ exportId }));
	}
	async exportPlatformForDownload(payload: { sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; forceName?: string }) {
		return this.link.send(new ExportPlatformForDownloadRequest(payload));
	}

	async importUploadedExport(payload: messageDefs.ImportUploadedExportOptions) {
		return this.link.send(new ImportUploadedExportRequest(payload));
	}

	async importBlueprint(payload: messageDefs.ImportBlueprintOptions) {
		return this.link.send(new ImportBlueprintRequest(payload));
	}

	async startTransfer(payload: { platformName?: string; sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; targetInstanceId: number; forceName?: string; targetPlanet?: string | null }) {
		return this.link.send(new StartPlatformTransferRequest(payload));
	}

	async closeUnknownUpload(operationId: string) {
		return this.link.send(new CloseUnknownUploadRequest({ operationId })) as Promise<messageDefs.SimpleResponse>;
	}

	async listLineageConflicts() {
		return this.link.send(new ListLineageConflictsRequest({})) as Promise<ReturnType<typeof messageDefs.ListLineageConflictsRequest.Response.fromJSON>>;
	}

	async resolvePlatformLineage(payload: ConstructorParameters<typeof messageDefs.ResolvePlatformLineageRequest>[0]) {
		return this.link.send(new ResolvePlatformLineageRequest(payload)) as Promise<ReturnType<typeof messageDefs.ResolvePlatformLineageRequest.Response.fromJSON>>;
	}

	async abandonPlatformResolution(requestId: string) {
		return this.link.send(new AbandonPlatformResolutionRequest({ requestId })) as Promise<ReturnType<typeof messageDefs.AbandonPlatformResolutionRequest.Response.fromJSON>>;
	}

	async loadTransactionLog(transferId: string) {
		const before = this.state.logDetails[transferId];
		const summaryBefore = this.state.transferSummaries.find(entry => entry.transferId === transferId);
		const response = await this.link.send(new GetTransactionLogRequest({ transferId })) as JsonObject;
		if (!getProp(response, "success", false)) {
			throw new Error(String(getProp(response, "error", "Failed to load transaction log")));
		}

		const existing = this.state.logDetails[transferId] || {};
		let transferInfo = getProp(response, "transferInfo", null) as JsonObject | null || existing.transferInfo || null;
		const responseEvents = getProp(response, "events", null);
		let events = Array.isArray(responseEvents) ? responseEvents as Array<LogEvent> : existing.events || [];
		let summary = getProp(response, "summary", null) as JsonObject | null || existing.summary || null;
		let detailRetained = getProp(response, "detailRetained", true) as boolean;
		let detailUnreadable = getProp(response, "detailUnreadable", undefined) as string | undefined;
		// A log push can arrive while the snapshot request is in flight. Preserve its evidence and outcome.
		if (existing !== before && existing.events?.length) {
			const latest = (entries: LogEvent[]) => Math.max(0, ...entries.map(entry => Number(entry.timestampMs) || 0));
			if (latest(existing.events) >= latest(events)) {
				transferInfo = existing.transferInfo || transferInfo;
				summary = existing.summary || summary;
				detailRetained = existing.detailRetained !== false;
				detailUnreadable = existing.detailUnreadable;
			}
			const identity = (entry: LogEvent) => JSON.stringify([entry.timestampMs, entry.eventType, entry.message]);
			const merged = new Map(events.map(entry => [identity(entry), entry]));
			for (const entry of existing.events) merged.set(identity(entry), entry);
			events = [...merged.values()].sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
		}
		const detail = {
			transferInfo,
			summary,
			events,
			detailRetained,
			detailUnreadable,
		};

		const transferSummary = summaryFromTransferInfo(transferInfo, events.length ? events[events.length - 1].timestampMs : null);
		const currentSummary = this.state.transferSummaries.find(entry => entry.transferId === transferId);
		if (transferSummary) {
			transferSummary.transferId = transferId;
			transferSummary.downloadable = currentSummary?.downloadable ?? false;
		}
		const latestSummaryTime = (entry?: TransferSummary | null) => Math.max(entry?.lastEventAt || 0, entry?.completedAt || 0, entry?.failedAt || 0, entry?.startedAt || 0);
		const keepPushedSummary = currentSummary !== summaryBefore
			&& latestSummaryTime(currentSummary) >= latestSummaryTime(transferSummary);

		this.setState({
			logDetails: {
				...this.state.logDetails,
				[transferId]: detail,
			},
			transferSummaries: transferSummary && !keepPushedSummary
				? mergeTransferSummary(this.state.transferSummaries, transferSummary)
				: this.state.transferSummaries,
		});
	}

	async handleTreeUpdate(event: JsonObject) {
		const revision = Number(event.revision ?? 0);
		if (!isFreshRevision(revision, this.state.lastTreeRevision)) {
			return;
		}
		const tree = (event.tree ?? {}) as { hosts?: Array<unknown>; unassignedInstances?: Array<unknown>; fileProblems?: Array<unknown> };

		this.setState({
			tree: {
				forceName: String(event.forceName || "player"),
				hosts: (tree.hosts || []) as NonNullable<SurfaceExportState["tree"]>["hosts"],
				unassignedInstances: (tree.unassignedInstances || []) as NonNullable<SurfaceExportState["tree"]>["unassignedInstances"],
				fileProblems: (tree.fileProblems || []) as NonNullable<SurfaceExportState["tree"]>["fileProblems"],
				revision,
				generatedAt: Number(event.generatedAt ?? Date.now()),
			},
			loadingTree: false,
			treeError: null,
			lastTreeRevision: revision,
		});
	}

	async handleTransferUpdate(event: JsonObject) {
		const revision = Number(event.revision ?? 0);
		if (!isFreshRevision(revision, this.state.lastTransferRevision)) {
			return;
		}

		this.setState({
			transferSummaries: mergeTransferSummary(this.state.transferSummaries, event.transfer as SurfaceExportState["transferSummaries"][number]),
			lastTransferRevision: revision,
		});
	}

	async handleLogUpdate(event: JsonObject) {
		const revision = Number(event.revision ?? 0);
		if (!isFreshRevision(revision, this.state.lastLogRevision)) {
			return;
		}
		const transferId = String(event.transferId || "");
		if (!transferId) {
			return;
		}

		const existing = this.state.logDetails[transferId] || { events: [] };
		if ((event.event as JsonObject)?.eventType === "timing_updated") {
			const timing = (event.event as JsonObject).timing;
			this.setState({ lastLogRevision: revision, logDetails: { ...this.state.logDetails, [transferId]: { ...existing, summary: { ...existing.summary, timing } } } });
			return;
		}
		const events = [...existing.events];
		const incoming = (event.event || {}) as LogEvent;
		const lastEvent = events.length ? events[events.length - 1] : null;
		const isDuplicate = lastEvent
			&& lastEvent.timestampMs === incoming.timestampMs
			&& lastEvent.eventType === incoming.eventType
			&& lastEvent.message === incoming.message;
		if (!isDuplicate) {
			events.push(incoming);
		}

		const detail = {
			...existing,
			detailRetained: true,
			detailUnreadable: undefined,
			transferInfo: (event.transferInfo as JsonObject) || existing.transferInfo || null,
			summary: (event.summary as JsonObject) || existing.summary || null,
			events,
		};

		let transferSummary = null;
		if (event.transferInfo) {
			transferSummary = summaryFromTransferInfo(event.transferInfo as JsonObject, incoming.timestampMs || null);
			if (transferSummary) {
				transferSummary.transferId = transferId;
				transferSummary.downloadable = this.state.transferSummaries.find(entry => entry.transferId === transferId)?.downloadable ?? false;
			}
		}

		this.setState({
			logDetails: {
				...this.state.logDetails,
				[transferId]: detail,
			},
			transferSummaries: transferSummary
				? mergeTransferSummary(this.state.transferSummaries, transferSummary)
				: this.state.transferSummaries,
			lastLogRevision: revision,
		});
	}
}

export default WebPlugin.fromContext;
