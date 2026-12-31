import { performance } from "node:perf_hooks";
import path from "path";
import type { Controller, ControllerPluginContext, InstanceRecord } from "@clusterio/controller";
import * as lib from "@clusterio/lib";
import { timingContext } from "./lib/history/timing.js";
import { PlatformArrivals, watchDestination } from "./lib/connections/chat-relay.js";
import { GatewayConfig } from "./lib/gateways/gateway-config.js";
import { GatewayLinks, GATEWAY_LINKS_FILENAME } from "./lib/gateways/gateway-links.js";
import { LineageRegistry, LINEAGE_REGISTRY_FILENAME } from "./lib/lineage/lineage-registry.js";
import { LineageResolver } from "./lib/lineage/lineage-resolution.js";
import { ControllerLineage } from "./lib/lineage/controller-lineage.js";
import type { Presence } from "./lib/lineage/lineage-classifier.js";
import { RouteAlertRelay } from "./lib/gateways/route-alert-relay.js";
import { ClusterPauseParticipant } from "./lib/connections/cluster-pause-participant.js";
import { AssetLibraryIcons, type AssetLibraryHostContext } from "./lib/connections/asset-library.js";
import { PlayerTravel } from "./lib/gateways/player-travel.js";
import { PlatformTree, instanceAddress } from "./lib/gateways/platform-tree.js";
import { TransactionLogger } from "./lib/history/transaction-logger.js";
import { SubscriptionManager } from "./lib/connections/subscription-manager.js";
import {
	controllerFileName, reportSave, serverStartRefusal, unreadableFile, type ControllerFile,
} from "./lib/storage/controller-files.js";
import { loadStoredExports, persistStoredExports } from "./lib/storage/export-storage.js";
import {
	cleanupOldExports,
	handleGetStoredExportRequest,
	handleListExportsRequest,
	handlePlatformExport,
	handlePlatformExportMeasured,
	listStoredExports,
	receivePlatformExport,
} from "./lib/storage/export-catalog.js";
import { PendingTransferStore } from "./lib/storage/pending-transfer-store.js";
import { loadControllerAudit, recordControllerAuditRow, retireQueueAuditRow } from "./lib/history/controller-audit.js";
import { buildAuditRow, type AuditRow } from "./lib/history/audit-ledger.js";
import { getTransactionLogWithEvidence, readTransactionLog } from "./lib/history/transaction-log-reader.js";
import {
	handleExportPlatformForDownloadRequest,
	handleExportPlatformForDownloadRequestMeasured,
	handleImportBlueprintRequest,
	handleImportBlueprintRequestAdmitted,
	handleImportOperationCompleteEvent,
	handleImportUploadedExportRequest,
	handleImportUploadedExportRequestMeasured,
	observeOperationRequest,
	type ImportUploadedExportResult,
	type SnapshotRequestEntry,
} from "./lib/imports/controller-operations.js";
import { TransferOrchestrator } from "./lib/transfers/transfer-orchestrator.js";
import { FailureLog, stackOf } from "./lib/common/failure-log.js";
import { logUserActions } from "./lib/history/user-actions.js";
import { createOperationRecord as buildOperationRecord } from "./lib/transfers/operation-record.js";
import { recoveryMode, hasUnresolvedOwnership, protectedSourceIndexes, type PlatformSourceOfTruth } from "./shared/recovery.js";
import type {
	IControllerPlugin,
	ActiveTransfer,
	OperationOptions,
	OperationType,
	PendingTransferIntent,
	SubscriptionState,
	StoredExport,
	PersistedTransactionLog,
} from "./lib/common/controller-types.js";
import type { TransactionLogEntryModel } from "./messages.js";
import * as messages from "./messages.js";
import { getErrorMessage, STORAGE_FILENAME } from "./helpers.js";

type InstanceStatusChange = { id: number; status?: string };

const GATEWAY_INSTANCE_CONFIG_FIELDS = new Set(["instance.name"]);
const TREE_INSTANCE_CONFIG_FIELDS = new Set(["instance.name"]);

export class ControllerPlugin implements IControllerPlugin {
	private static readonly instances = new WeakMap<Controller, ControllerPlugin>();

	private constructor(
		readonly controller: Controller,
		readonly logger: lib.Logger,
		private readonly pluginContext?: ControllerPluginContext,
	) {}

	static async fromContext(context: ControllerPluginContext): Promise<ControllerPlugin> {
		const { controller, logger, plugin: info } = context;
		const plugin = new ControllerPlugin(controller, logger, context);
		await plugin.init();
		controller.hooks.shutdown.attach(info.name, () => plugin.onShutdown());
		controller.hooks.instanceStatusChanged.attach(info.name, instance => plugin.onInstanceStatusChanged(instance));
		controller.hooks.instanceConfigFieldChanged.attach(info.name, (instance, field) => plugin.onInstanceConfigFieldChanged(instance, field));
		controller.hooks.controllerConfigFieldChanged.attach(info.name, field => plugin.onControllerConfigFieldChanged(field));
		controller.hooks.hostConnectionEvent.attach(info.name, () => plugin.onHostConnectionEvent());
		controller.hooks.controlConnectionEvent.attach(info.name, (connection, event) => plugin.onControlConnectionEvent(connection, event));
		controller.hooks.playerEvent.attach(info.name, (instance, event) => plugin.playerTravel.onPlayerEvent(instance, event));
		ControllerPlugin.instances.set(controller, plugin);
		return plugin;
	}

	static get(controller: Controller): ControllerPlugin | undefined {
		return ControllerPlugin.instances.get(controller);
	}

	private get c(): Controller { return this.controller; }

	platformStorage!: Map<string, StoredExport>;
	activeTransfers!: Map<string, ActiveTransfer>;
	transactionLogs!: Map<string, TransactionLogEntryModel[]>;
	persistedTransactionLogs!: PersistedTransactionLog[];
	surfaceExportSubscriptions!: Map<{ send: (event: unknown) => void; user: { checkPermission: (permission: string) => void } }, SubscriptionState>;
	treeRevision!: number;
	transferRevision!: number;
	logRevision!: number;
	lastTreeForceName!: string;
	storagePath!: string;
	storageLoadError!: string | null;
	unsavedFiles?: Set<ControllerFile>;
	failures?: FailureLog;
	auditSkippedLines?: number;
	savedExports: ReadonlySet<string> = new Set();
	exportWritesRunning = 0;
	gatewayConfig?: GatewayConfig;
	routeAlerts?: RouteAlertRelay;
	clusterPause?: ClusterPauseParticipant;
	assetLibrary!: AssetLibraryIcons;
	consecutiveStorageWriteFailures!: number;
	transactionLogPath!: string;
	auditLedgerPath!: string;
	auditIndex!: Map<string, AuditRow>;
	auditRevisions!: Map<string, number>;
	transactionLogLoadError!: string | null;
	platformTree!: PlatformTree;
	txLogger!: TransactionLogger;
	subscriptions!: SubscriptionManager;
	orchestrator!: TransferOrchestrator;
	private _pendingStore?: PendingTransferStore;
	private recoveryTimer?: ReturnType<typeof setInterval>;
	auditLoadError: string | null = null;
	startingInstances = new Set<number>();
	private planetReportWarned?: Set<number>;
	recoveryReservations = new Map<number, { epoch: string; mode: PlatformSourceOfTruth; allowAdoption: boolean; protectedSourceIndexes: number[] }>();
	lineageRegistry!: LineageRegistry;
	resolver!: LineageResolver;
	snapshotRequests = new Map<string, SnapshotRequestEntry>();
	importCompletions = new Map<string, Promise<void>>();
	playerTravel!: PlayerTravel;
	private lineageService?: ControllerLineage;

	get pendingTransfersPath(): string {
		return this.pendingStore.filePath ?? "";
	}

	set pendingTransfersPath(next: string) {
		this.pendingStore.filePath = next;
	}

	private createPendingStore(): PendingTransferStore {
		const self = this;
		return new PendingTransferStore({
			get logger() { return self.logger; },
			get unsavedFiles() { return self.unsavedFiles; },
			set unsavedFiles(next) { self.unsavedFiles = next; },
			get subscriptions() { return self.subscriptions; },
			get lastTreeForceName() { return self.lastTreeForceName; },
			onPendingChanged: () => self.clusterPauseHoldsChanged(),
		});
	}

	get pendingStore(): PendingTransferStore {
		return this._pendingStore ??= this.createPendingStore();
	}

	get pendingTransfers(): Map<string, PendingTransferIntent> {
		return this.pendingStore.map;
	}

	set pendingTransfers(next: Map<string, PendingTransferIntent>) {
		this.pendingStore.map = next;
	}

	get pendingTransfersLoadError(): string | null {
		return this.pendingStore.loadError;
	}

	set pendingTransfersLoadError(next: string | null) {
		this.pendingStore.loadError = next;
	}

	private get lineage() { return this.lineageService ??= new ControllerLineage(this); }

	async init() {
		this.logger.info("Surface Export controller plugin initializing...");

		this.platformStorage = new Map();
		this.activeTransfers = new Map();
		this.transactionLogs = new Map();
		this.persistedTransactionLogs = [];
		this.surfaceExportSubscriptions = new Map();
		this.treeRevision = 0;
		this.transferRevision = 0;
		this.logRevision = 0;
		this.lastTreeForceName = "player";
		this.storageLoadError = null;
		this.consecutiveStorageWriteFailures = 0;

		const database = String(this.c.config.get("controller.database_directory"));
		const file = (name: string) => path.resolve(database, name);
		this.storagePath = file(STORAGE_FILENAME);
		this.transactionLogPath = file(controllerFileName("transferDetails"));
		this.auditLedgerPath = file(controllerFileName("transferHistory"));
		this.auditIndex = new Map();
		this.auditRevisions = new Map();
		this.transactionLogLoadError = null;
		this.playerTravel = new PlayerTravel(this.c, this.logger);
		this.playerTravel.save = write => reportSave(this, "playerLocations", write);
		await this.playerTravel.load(file(controllerFileName("playerLocations")));

		this.platformTree = new PlatformTree(this, messages);
		this.txLogger = new TransactionLogger(this);
		this.subscriptions = new SubscriptionManager(this, lib, messages);
		this._pendingStore = this.createPendingStore();
		this.pendingTransfersPath = file(controllerFileName("openTransfers"));
		this.orchestrator = new TransferOrchestrator(this, messages);

		await this.loadStorage();
		await this.txLogger.loadTransactionLogs();
		await this.loadAuditIndex();
		const gatewayLinks = new GatewayLinks(this.logger);
		await gatewayLinks.load(file(GATEWAY_LINKS_FILENAME));
		const gateways = new GatewayConfig(this.c, this.logger, {
			isInstanceOnline: id => this.isInstanceOnline(id),
			resolveInstanceName: id => this.platformTree.resolveInstanceName(id),
			appliedPlanetsChanged: () => this.subscriptions.queueTreeBroadcast(this.lastTreeForceName || "player"),
		}, gatewayLinks);
		this.gatewayConfig = gateways;
		const routeAlerts = new RouteAlertRelay(this.c, this.logger, id => this.isInstanceOnline(id));
		this.routeAlerts = routeAlerts;
		this.c.handle(messages.RouteAlertEvent, async (event: messages.RouteAlertEvent, src: { id: number }) => routeAlerts.accept(src.id, event.alert));
		await this.loadPendingTransfers();
		this.lineageRegistry = new LineageRegistry();
		this.lineageRegistry.save = write => reportSave(this, "platformHistories", write);
		await this.lineageRegistry.load(file(LINEAGE_REGISTRY_FILENAME));
		if (this.lineageRegistry.fileMissing && this.hasLineageHistory()) {
			this.lineageRegistry.markUnreadable("the file is missing although completed transfers or stored exports show it was written");
		}
		if (this.lineageRegistry.loadError) this.logger.error(this.lineageRegistry.loadError);
		await this.orchestrator.requestQueue.init(file(controllerFileName("transferQueue")),
			[...this.platformStorage.keys(), ...this.auditIndex.keys(), ...this.pendingTransfers.keys(),
				...this.persistedTransactionLogs.map(log => log.transferId)]);
		this.orchestrator.restoreImportObservations();

		this.registerHandlers(gateways);

		this.clusterPause = new ClusterPauseParticipant(this, this.logger);
		this.clusterPause.attach(this.c);
		this.assetLibrary = new AssetLibraryIcons(this.pluginContext as unknown as AssetLibraryHostContext | undefined);
		await this.assetLibrary.connect();

		this.logger.info("Surface Export controller plugin initialized");
		this.startRecovery();
	}

	private registerHandlers(gateways: GatewayConfig) {
		const byUser = logUserActions(this);
		this.c.handle(messages.OperationTimingEvent, async (event: messages.OperationTimingEvent) => {
			this.txLogger.acceptTiming(event.record);
		});
		this.c.handle(messages.PlatformExportEvent, this.receivePlatformExport.bind(this));
		this.c.handle(messages.ListExportsRequest, this.handleListExportsRequest.bind(this));
		this.c.handle(messages.GetStoredExportRequest, byUser.downloadExport(this.handleGetStoredExportRequest.bind(this)));
		this.c.handle(messages.ImportUploadedExportRequest, byUser.importOrRestore(this.handleImportUploadedExportRequest.bind(this)));
		this.c.handle(messages.ImportBlueprintRequest, byUser.buildBlueprint(this.handleImportBlueprintRequest.bind(this)));
		this.c.handle(messages.ExportPlatformForDownloadRequest, byUser.downloadShip(this.handleExportPlatformForDownloadRequest.bind(this)));
		this.c.handle(messages.TransferPlatformRequest, byUser.transferExport(request =>
			this.trackAdmission(() => this.orchestrator.handleTransferPlatformRequest(request))));
		this.c.handle(messages.StartPlatformTransferRequest, byUser.startTransfer(request =>
			this.trackAdmission(() => this.orchestrator.handleStartPlatformTransferRequest(request))));
		this.c.handle(messages.TransferValidationEvent, this.orchestrator.handleTransferValidation.bind(this.orchestrator));
		this.c.handle(messages.ImportOperationCompleteEvent, this.handleImportOperationCompleteEvent.bind(this));
		this.c.handle(messages.ArrivalWarningsRequest, this.handleArrivalWarningsRequest.bind(this));
		this.c.handle(messages.GetRunningSettingsRequest, async ({ instanceId, scope }: messages.GetRunningSettingsRequest) => {
			if (!this.isInstanceOnline(instanceId)) throw new Error("Server unavailable");
			const report = await this.c.sendTo({ instanceId }, new messages.ReadRunningSettingsRequest(instanceId, scope));
			if (!this.isInstanceOnline(instanceId) || report.instanceId !== instanceId) throw new Error("Server changed");
			return report;
		});
		this.c.handle(messages.GetPlatformTreeRequest, this.handleGetPlatformTreeRequest.bind(this));
		this.c.handle(messages.ListTransactionLogsRequest, this.handleListTransactionLogsRequest.bind(this));
		this.c.handle(messages.GetTransactionLogRequest, this.handleGetTransactionLog.bind(this));
		this.c.handle(messages.SetSurfaceExportSubscriptionRequest, this.subscriptions.handleSetSurfaceExportSubscriptionRequest.bind(this.subscriptions));
		this.c.handle(messages.PlatformStateChangedEvent, this.handlePlatformStateChanged.bind(this));
		this.c.handle(messages.GetGatewaysRequest, gateways.handleGetGatewaysRequest.bind(gateways));
		this.c.handle(messages.GetLocationIconRequest, (request: messages.GetLocationIconRequest) => this.assetLibrary.getLocationIcon(request));
		this.c.handle(messages.SetGatewayLinkRequest, byUser.changeLinks(async request => {
			const result = await gateways.handleSetGatewayLinkRequest(request);
			this.subscriptions.queueTreeBroadcast(this.lastTreeForceName || "player");
			return result;
		}));
		this.c.handle(messages.GetGatewayConfigRequest, gateways.handleGetGatewayConfigRequest.bind(gateways));
		this.c.handle(messages.RecoveryPolicyRequest, this.handleRecoveryPolicyRequest.bind(this));
		this.c.handle(messages.LineageClassifyRequest, this.handleLineageClassifyRequest.bind(this));
		this.resolver = this.createResolver();
		this.c.handle(messages.ListLineageConflictsRequest, this.handleListLineageConflictsRequest.bind(this));
		this.c.handle(messages.ResolvePlatformLineageRequest, byUser.decide(this.handleResolvePlatformLineageRequest.bind(this)));
		this.c.handle(messages.AbandonPlatformResolutionRequest, byUser.abandonDecision(this.handleAbandonPlatformResolutionRequest.bind(this)));
		this.c.handle(messages.CloseUnknownUploadRequest, byUser.closeUpload(request => this.orchestrator.closeUnknownUpload(request.operationId)));
		this.c.handle(messages.GetInstanceRosterRequest, this.handleGetInstanceRosterRequest.bind(this));
	}

	private startRecovery() {
		if (this.pendingTransfers.size > 0) {
			this.logger.warn(`${this.pendingTransfers.size} pending transfer(s); recovery requires a validated destination hold and matching source identity or deletion receipt.`);
		}
		let nextRecovery = 0;
		this.recoveryTimer = setInterval(() => {
			const recover = performance.now() >= nextRecovery;
			if (recover) nextRecovery = performance.now() + 30_000;
			const failures = this.failures ??= new FailureLog(), what = recover ? "recover" : "observe";
			void (recover ? this.orchestrator.recoverPendingTransfers() : this.orchestrator.observeJobs()).then(() => failures.worked(what), error => {
				if (failures.isNew(what, error)) this.logger.error(`Transfer recovery failed: ${stackOf(error)}`);
			});
		}, 5_000);
		this.recoveryTimer.unref();
	}

	async handleRecoveryPolicyRequest(request: messages.RecoveryPolicyRequest, source?: { id: number }) {
		if (!source || source.id !== request.instanceId) throw new Error("Recovery instance identity mismatch");
		if (!Number.isInteger(request.instanceId) || !this.c.instances.get(request.instanceId) || !request.epoch) {
			throw new Error("Invalid recovery instance or epoch");
		}
		const refusal = serverStartRefusal(this);
		// Not UnavailableError: that one means a controller that is away, and a damaged file does not come back by itself.
		if (refusal) throw new Error(refusal);
		if (request.action === "begin") {
			const existing = this.recoveryReservations.get(request.instanceId);
			if (existing?.epoch === request.epoch) return existing;
			const session = { epoch: request.epoch, mode: recoveryMode(this.controller.config.get("surface_export.platform_source_of_truth")),
				allowAdoption: !hasUnresolvedOwnership(request.instanceId, this.pendingTransfers.values(), this.activeTransfers.values()),
				protectedSourceIndexes: protectedSourceIndexes(request.instanceId, this.pendingTransfers.values(), this.activeTransfers.values()) };
			this.recoveryReservations.set(request.instanceId, session);
			this.clusterPauseHoldsChanged();
			return session;
		}
		const session = this.recoveryReservations.get(request.instanceId);
		if (request.action !== "finish" || session?.epoch !== request.epoch) throw new Error("Recovery session changed; restart the instance");
		if (request.planets !== undefined && this.gatewayConfig?.recordAppliedPlanets(request.instanceId, request.planets)) {
			this.subscriptions.queueTreeBroadcast(this.lastTreeForceName || "player");
		}
		if (request.planets === undefined) this.unreportedPlanets(request.instanceId);
		this.recoveryReservations.delete(request.instanceId);
		this.startingInstances?.delete(request.instanceId);
		this.clusterPauseHoldsChanged();
		this.refreshGatewaysAfterRecovery(request.instanceId);
		return session;
	}

	private unreportedPlanets(instanceId: number) {
		if (this.gatewayConfig?.forgetAppliedPlanets(instanceId)) this.subscriptions.queueTreeBroadcast(this.lastTreeForceName || "player");
		const warned = this.planetReportWarned ??= new Set();
		if (warned.has(instanceId)) return;
		warned.add(instanceId);
		this.logger.warn(`Instance ${instanceId} finished startup without reporting its planets, so other servers see no planets on it. `
			+ "Its host runs an older Surface Export; update every host to the controller's version.");
	}

	handleLineageClassifyRequest(request: messages.LineageClassifyRequest, source?: { id: number }) {
		return this.lineage.handleLineageClassifyRequest(request, source);
	}

	createResolver(options?: { snapshotWaitMs: number; pollMs: number }) {
		return new LineageResolver(this.lineage, messages, options);
	}

	async handleListLineageConflictsRequest(request: messages.ListLineageConflictsRequest) {
		const unreadable = unreadableFile(this, "platformHistories");
		if (unreadable) throw new lib.UnavailableError(unreadable);
		return this.resolver.list(request.instanceId ?? null);
	}

	async handleResolvePlatformLineageRequest(request: messages.ResolvePlatformLineageRequest) {
		return this.trackAdmission(() => this.admitPlatformResolution(request));
	}

	private async admitPlatformResolution(request: messages.ResolvePlatformLineageRequest) {
		const known = this.lineageRegistry?.listResolutions().some(record => record.requestId === request.requestId);
		const clusterPaused = known ? null : this.clusterPauseRefusal([request.instanceId]);
		if (clusterPaused) return { success: false, refused: true, error: `${clusterPaused} Nothing was resolved.` };
		const unreadable = known ? null : unreadableFile(this, "openTransfers") ?? unreadableFile(this, "platformHistories");
		if (unreadable) return { success: false, refused: true, error: `${unreadable} Nothing was resolved.` };
		const result = await this.resolver.resolve(request);
		this.subscriptions?.queueTreeBroadcast(this.lastTreeForceName || "player");
		return result;
	}

	async handleAbandonPlatformResolutionRequest(request: messages.AbandonPlatformResolutionRequest) {
		const unreadable = unreadableFile(this, "platformHistories");
		if (unreadable) return { success: false, refused: true, error: `${unreadable} Nothing was abandoned.` };
		const result = await this.resolver.abandon(request.requestId);
		this.subscriptions?.queueTreeBroadcast(this.lastTreeForceName || "player");
		return result;
	}

	hasLineageHistory() { return this.lineage.hasLineageHistory(); }

	lineagePresence(wanted: Map<number, Set<string>>): Promise<Map<string, Presence>> {
		return this.lineage.lineagePresence(wanted);
	}

	private refreshGatewaysAfterRecovery(instanceId: number) {
		const gateways = this.gatewayConfig;
		if (!gateways) return;
		void gateways.pushGatewayConfigToAllSources().catch((err: unknown) =>
			this.logger.error(`Gateway refresh after instance ${instanceId} recovered failed: ${stackOf(err)}`));
	}

	requireRecoveryReady(instanceId: number) {
		if (this.recoveryReservations.has(instanceId)) throw new Error("Instance is reconciling its loaded save; retry after recovery completes");
	}

	async onShutdown() {
		this.chatRelay?.stop();
		if (this.recoveryTimer) clearInterval(this.recoveryTimer);
		this.orchestrator.stop();
		this.gatewayConfig?.stop();
		this.subscriptions.treeBroadcastLimiter.cancel();
		await this.assetLibrary?.close();
		this.logger.info(`Shutting down - ${this.platformStorage.size} platforms in storage`);
	}

	onControlConnectionEvent(connection: unknown, event: string) {
		if (event === "close") {
			this.surfaceExportSubscriptions.delete(
				connection as { send: (event: unknown) => void; user: { checkPermission: (permission: string) => void } },
			);
		}
	}

	onHostConnectionEvent() {
		this.subscriptions.queueTreeBroadcast(this.lastTreeForceName || "player");
	}

	async onInstanceStatusChanged(instance?: InstanceStatusChange) {
		if (instance) this.trackStarting(instance.id, instance.status);
		this.subscriptions.queueTreeBroadcast(this.lastTreeForceName || "player");
		if (instance && instance.status === "running" && this.routeAlerts) await this.routeAlerts.replayTo(instance.id);
		const gateways = this.gatewayConfig;
		if (!gateways) return;
		if (instance?.status === "deleted") await gateways.forgetDeletedInstance(instance.id);
		await gateways.pushGatewayConfigToAllSources();
	}

	async onInstanceConfigFieldChanged(_instance: InstanceRecord, field: string) {
		if (TREE_INSTANCE_CONFIG_FIELDS.has(field)) this.subscriptions.queueTreeBroadcast(this.lastTreeForceName || "player");
		const gateways = this.gatewayConfig;
		if (!GATEWAY_INSTANCE_CONFIG_FIELDS.has(field) || !gateways) return;
		await gateways.pushGatewayConfigToAllSources();
	}

	async onControllerConfigFieldChanged(field: string) {
		if (field !== "surface_export.passenger_carry_armor" && field !== "surface_export.passenger_carry_inventory") return;
		await this.gatewayConfig?.pushGatewayConfigToAllSources();
	}

	readonly chatRelay = new PlatformArrivals();
	readonly chatRelayV1 = this.chatRelay.released;

	receivePlatformExport(event: messages.PlatformExportEvent, src: lib.Address) {
		return receivePlatformExport(this, event, src);
	}

	handlePlatformExport(event: messages.PlatformExportEvent) {
		return handlePlatformExport(this, event);
	}

	handlePlatformExportMeasured(event: messages.PlatformExportEvent) {
		return handlePlatformExportMeasured(this, event);
	}

	async handlePlatformStateChanged(event: { forceName?: string }) {
		this.subscriptions.queueTreeBroadcast(event.forceName || "player");
	}

	cleanupOldExports(maxStorage: number) {
		return cleanupOldExports(this, maxStorage);
	}

	listStoredExports() {
		return listStoredExports(this);
	}

	handleListExportsRequest() {
		return handleListExportsRequest(this);
	}

	handleGetStoredExportRequest(request: { exportId: string }) {
		return handleGetStoredExportRequest(this, request);
	}

	async createOperationRecord(operationType: OperationType, options: OperationOptions = {}) {
		const operation = buildOperationRecord(operationType, {
			...options,
			resolveInstanceName: (instanceId: number) => this.platformTree.resolveInstanceName(instanceId),
		});
		await this.txLogger.archiveRecycledTransferId(operation.transferId, operation.startedAt);
		this.activeTransfers.set(operation.transferId, operation);
		const observation = timingContext.getStore();
		if (observation) this.txLogger.bindObservation(observation.jobId, operation.transferId);
		else this.txLogger.beginObservation(operation.transferId);
		await this.recordTransferStarted(operation);
		return operation;
	}

	handleImportUploadedExportRequest(request: messages.ImportUploadedExportOptions) {
		return handleImportUploadedExportRequest(this, request);
	}

	observeUploadedImport(request: messages.ImportUploadedExportOptions): Promise<ImportUploadedExportResult> {
		return observeOperationRequest(this, "import", request, () => this.handleImportUploadedExportRequestMeasured(request));
	}

	handleImportUploadedExportRequestMeasured(request: messages.ImportUploadedExportOptions): Promise<ImportUploadedExportResult> {
		return handleImportUploadedExportRequestMeasured(this, request);
	}

	handleImportBlueprintRequest(request: messages.ImportBlueprintOptions) {
		return handleImportBlueprintRequest(this, request);
	}

	handleImportBlueprintRequestAdmitted(request: messages.ImportBlueprintOptions) {
		return handleImportBlueprintRequestAdmitted(this, request);
	}

	handleExportPlatformForDownloadRequest(request: { sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; forceName?: string }) {
		return handleExportPlatformForDownloadRequest(this, request);
	}

	handleExportPlatformForDownloadRequestMeasured(request: { sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; forceName?: string }) {
		return handleExportPlatformForDownloadRequestMeasured(this, request);
	}

	handleImportOperationCompleteEvent(event: messages.ImportOperationCompleteEvent): Promise<void> {
		return handleImportOperationCompleteEvent(this, event);
	}

	async handleArrivalWarningsRequest(request: messages.ArrivalWarningsRequest, source: { id: number }): Promise<messages.SimpleResponse> {
		if (await this.txLogger.recordArrivalWarnings(request.transferId, source.id, request.warnings)) return { success: true };
		return { success: false, error: unreadableFile(this, "transferDetails") ?? unreadableFile(this, "transferHistory") ?? "The history cannot be read." };
	}

	async handleGetPlatformTreeRequest(request: { forceName?: string }) {
		const forceName = request.forceName || "player";
		this.lastTreeForceName = forceName;
		const tree = await this.platformTree.buildPlatformTree(forceName);
		this.treeRevision += 1;
		return {
			revision: this.treeRevision,
			generatedAt: Date.now(),
			forceName,
			hosts: tree.hosts,
			unassignedInstances: tree.unassignedInstances,
			fileProblems: tree.fileProblems,
		};
	}

	async handleListTransactionLogsRequest(request: { limit?: number } | undefined) {
		return this.txLogger.getTransferSummaries(request?.limit || 50);
	}

	handleGetTransactionLog(request: { transferId?: string }) {
		return getTransactionLogWithEvidence(this as unknown as {
			controller?: Controller;
			c?: Pick<Controller, "sendTo">;
			readTransactionLog: ControllerPlugin["readTransactionLog"];
		}, request);
	}

	readTransactionLog(request: { transferId?: string }) {
		return readTransactionLog(this, request);
	}

	async loadStorage() {
		return loadStoredExports(this);
	}

	async persistStorage() {
		return persistStoredExports(this);
	}

	async loadAuditIndex() {
		return loadControllerAudit(this);
	}

	async recordAuditRow(row: AuditRow) {
		return recordControllerAuditRow(this, row);
	}

	async retireQueueAuditRow(queueId: string, canonicalId: string) {
		return retireQueueAuditRow(this, queueId, canonicalId);
	}

	async recordTransferStarted(transfer: ActiveTransfer) {
		await this.recordAuditRow(buildAuditRow({
			transferId: transfer.transferId,
			rowKind: "start",
			savedAt: Date.now(),
			eventCount: this.transactionLogs.get(transfer.transferId)?.length ?? 0,
			lastEventAt: this.txLogger.getLastEventTimestamp(transfer.transferId),
			info: this.txLogger.buildTransferInfo(transfer),
		}));
	}

	async loadPendingTransfers() {
		return this.pendingStore.load(this.pendingTransfersPath);
	}

	async persistPendingTransfers(requiredTransferId?: string) {
		return this.pendingStore.persist(requiredTransferId);
	}

	persistPendingTransfer(intent: PendingTransferIntent, deferWrite = false): void {
		this.pendingStore.set(intent, deferWrite);
	}

	async removePendingTransfer(transferId: string, arrivalName?: string, current?: () => boolean): Promise<void> {
		const retired = this.pendingStore.retire(transferId);
		if (!retired) return;
		// Only the caller that retires a durable recovery intent can announce its arrival.
		if (arrivalName) {
			void this.chatRelay.announce(this.c, retired.intent, arrivalName, retired.persisted, current ?? watchDestination(this.c, retired.intent.targetInstanceId))
				.catch(error => this.logger.warn(`Chat Relay did not get the arrival of ${JSON.stringify(arrivalName)} (transfer ${transferId}): ${getErrorMessage(error)}`));
		}
		await retired.persisted;
	}

	async autoPauseRefusal(instanceId: number, role: "source" | "destination"): Promise<string | null> {
		const { autoPause, tickPaused, error } = await this.platformTree.requestInstancePlatforms(instanceId);
		if (!error && autoPause === false && tickPaused === false) return null;
		const name = this.platformTree.resolveInstanceName(instanceId);
		const label = `The ${role} instance ${name ? `"${name}" ` : ""}(${instanceId})`;
		if (error || (autoPause !== true && autoPause !== false)) {
			return `${label} has unavailable auto-pause status. `
				+ "Work was not admitted; retry after the instance confirms auto_pause is off."
				+ (error ? ` Status request failed: ${error}` : " Check the instance settings and restart it if needed.");
		}
		if (autoPause === true) {
			return `${label} has auto-pause on, so it stops running while no players are online. `
				+ "Platform transfers, imports and exports are refused there; turn off auto_pause in its factorio.settings and restart it.";
		}
		if (tickPaused === true) {
			return `${label} has its game paused (game.tick_paused), so work there would stop halfway. Work was not admitted. `
				+ "If the cluster_pause plugin is not loaded there, resume the game with /sc game.tick_paused = false, then retry.";
		}
		return `${label} did not report whether its game is paused. Work was not admitted; retry once the instance answers. `
			+ "If its Surface Export plugin is older than the controller's, restart the instance on the current version.";
	}

	clusterPauseRefusal(instanceIds: number[]): string | null {
		return this.clusterPause?.refusal(instanceIds) ?? null;
	}

	clusterPauseHoldsChanged(): void {
		this.clusterPause?.changed();
	}

	trackAdmission<T>(work: () => Promise<T>): Promise<T> {
		return this.clusterPause ? this.clusterPause.track(work) : work();
	}

	trackStarting(instanceId: number, status: string | undefined): void {
		const loaded = this.c.instances.get(instanceId)?.config.get("surface_export.load_plugin") !== false;
		const before = this.startingInstances.size;
		if (status === "starting" && loaded) this.startingInstances.add(instanceId);
		else if (status !== "running") this.startingInstances.delete(instanceId);
		if (this.startingInstances.size !== before) this.clusterPauseHoldsChanged();
	}

	isInstanceOnline(instanceId: number): boolean {
		if (this.recoveryReservations.has(instanceId) || this.startingInstances?.has(instanceId)) return false;
		const inst = this.c.instances.get(instanceId);
		if (!inst || inst.isDeleted) {
			return false;
		}
		const assignedHost = inst.config.get("instance.assigned_host");
		if (assignedHost === null || assignedHost === undefined) return false;
		const hostId = Number(assignedHost);
		const host = Number.isInteger(hostId) ? this.c.hosts.get(hostId) : null;
		return Boolean(host?.connected) && String(inst.status) === "running";
	}

	async handleGetInstanceRosterRequest(request: { instanceId: number }) {
		const requesterId = Number(request.instanceId);
		const instances: messages.RosterInstance[] = [];
		for (const inst of this.c.instances.values()) {
			if (inst.isDeleted) {
				continue;
			}
			const hostId = Number(inst.config.get("instance.assigned_host"));
			const host = Number.isInteger(hostId) ? this.c.hosts.get(hostId) : null;
			instances.push({
				instanceId: inst.id,
				name: String(inst.config.get("instance.name") ?? inst.id),
				address: instanceAddress(host?.publicAddress, inst.gamePort ?? null),
				online: this.isInstanceOnline(inst.id),
				self: inst.id === requesterId,
			});
		}
		return { instances };
	}
}

export default ControllerPlugin.fromContext;
