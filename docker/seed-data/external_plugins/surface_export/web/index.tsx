import { notification } from "antd";
import type { Control, WebPluginContext } from "@clusterio/web_ui";
import * as messageDefs from "../messages.js";
import SurfaceExportPage, { SidebarLabel } from "./SurfaceExportPage.js";
import { buildTreeStateFromSnapshot, mergeIncomingLogEvent, mergeLoadedTransactionLog } from "./shared/log-merge.js";
import type { JsonObject, SurfaceExportPlugin, SurfaceExportState } from "./shared/view-models.js";

import { mergeTransferSummary, getErrorMessage, getProp } from "./shared/utils.js";
import { decideSnapshot, entriesChangedSince, freshRevisionWatermarks, isFreshRevision } from "../shared/revision-gate.js";
import { nextLiveStatus, resubscribeDelayMs, shouldRetryResubscribe } from "../shared/live-status.js";
import type { ConnectionEvent, SyncOutcome } from "../shared/live-status.js";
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
	send: <T = unknown>(message: unknown) => Promise<T>;
	handle: (message: unknown, handler: (payload: unknown) => void | Promise<void>) => void;
};

function useSurfaceExportPlugin(control: Control): SurfaceExportPlugin {
	const plugin = WebPlugin.get(control);
	if (!plugin) throw new Error("The Surface Export web plugin is not loaded for this connection");
	return plugin;
}

const QUARANTINE_POLL_MS = 30_000;
const CONNECTION_EVENTS: readonly ConnectionEvent[] = ["connect", "drop", "resume", "close"];

export class WebPlugin implements SurfaceExportPlugin {
	private static readonly instances = new WeakMap<Control, WebPlugin>();
	private readonly link: ControlLike;

	private callbacks: Array<() => void>;
	private state: SurfaceExportState;
	private resubscribeTimer: ReturnType<typeof setTimeout> | null = null;
	private quarantineTimer: ReturnType<typeof setInterval> | null = null;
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
				content: <SurfaceExportPage resolvePlugin={useSurfaceExportPlugin} />,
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
		}, QUARANTINE_POLL_MS);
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
			}, delayMs);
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
					tree: buildTreeStateFromSnapshot(treeResponse, snapshot.watermark ?? 0),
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

	async getStoredExport(exportId: string): Promise<JsonObject> {
		return this.link.send<JsonObject>(new GetStoredExportRequest({ exportId }));
	}
	async exportPlatformForDownload(payload: { sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; forceName?: string }): Promise<JsonObject> {
		return this.link.send<JsonObject>(new ExportPlatformForDownloadRequest(payload));
	}

	async importUploadedExport(payload: messageDefs.ImportUploadedExportOptions): Promise<JsonObject> {
		return this.link.send<JsonObject>(new ImportUploadedExportRequest(payload));
	}

	async importBlueprint(payload: messageDefs.ImportBlueprintOptions): Promise<JsonObject> {
		return this.link.send<JsonObject>(new ImportBlueprintRequest(payload));
	}

	async startTransfer(payload: { platformName?: string; sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; targetInstanceId: number; forceName?: string; targetPlanet?: string | null }): Promise<JsonObject> {
		return this.link.send<JsonObject>(new StartPlatformTransferRequest(payload));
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

		this.setState(mergeLoadedTransactionLog(this.state, transferId, response, before, summaryBefore));
	}

	async handleTreeUpdate(event: JsonObject) {
		const revision = Number(event.revision ?? 0);
		if (!isFreshRevision(revision, this.state.lastTreeRevision)) {
			return;
		}
		const tree = (event.tree ?? {}) as { hosts?: Array<unknown>; unassignedInstances?: Array<unknown>; fileProblems?: Array<unknown> };

		this.setState({
			tree: buildTreeStateFromSnapshot({
				forceName: event.forceName,
				hosts: tree.hosts,
				unassignedInstances: tree.unassignedInstances,
				fileProblems: tree.fileProblems,
				generatedAt: event.generatedAt,
			}, revision),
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
		const next = mergeIncomingLogEvent(this.state, event, revision);
		if (next) this.setState(next);
	}
}

export default WebPlugin.fromContext;
