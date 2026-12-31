import type { Controller } from "@clusterio/controller";
import type { ImportOperationCompleteEvent, PlatformExportEvent } from "../../messages.js";
import type {
	ArrivalWarning,
	AuditRow,
	ExportMetrics,
	ImportMetrics,
	PassengerManifestEntry,
	PayloadMetrics,
	TransactionLogEntryModel,
	TransferSummaryModel,
	ValidationResult,
} from "../../shared/dto.js";
import type { JobObservation } from "../../shared/job-status.js";
import type { LineageEntry, TransferCommit } from "../../shared/lineage.js";
import type { PlatformSourceOfTruth, SourceRollback } from "../../shared/recovery.js";
import type { OperationTiming, TimingClockContract } from "../../shared/timing.js";
import type { PendingTransferStore } from "../storage/pending-transfer-store.js";

export type OperationType = "transfer" | "export" | "import";

export type TransferStatus =
	| "queued"
	| "preparing"
	| "transporting"
	| "in_progress"
	| "awaiting_validation"
	| "awaiting_completion"
	| "completed"
	| "failed"
	| "cleanup_failed"
	| "error"
	| "unknown";

export interface PhaseRecord {
	startMs: number;
	endMs?: number;
	durationMs?: number;
}

export interface ActiveTransfer {
	arrivalWarnings?: ArrivalWarning[];
	platformUid?: string;
	lineage?: string | null;
	lineageGeneration?: number | null;
	sourceRollback?: SourceRollback;
	lateDestinationCleanup?: boolean;
	destinationJobId?: string;
	jobEpoch?: string;
	jobObservation?: JobObservation;
	awaitingLateVerdict?: boolean;
	queuedRequestId?: string;
	queueReason?: string;
	timingPendingRecovery?: boolean;
	timing?: OperationTiming;
	observedDurationMs?: number;
	transferId: string;
	operationType: OperationType;
	exportId: string | null;
	sourceExportId?: string | null;
	artifactSizeBytes: number | null;
	platformName: string;
	platformIndex: number;
	forceName: string;
	sourceInstanceId: number;
	sourceInstanceName: string | null;
	targetInstanceId: number;
	targetInstanceName: string | null;
	startedAt: number | null;
	status: TransferStatus;
	completedAt?: number | null;
	failedAt?: number | null;
	error?: string | null;
	payloadMetrics?: PayloadMetrics;
	exportMetrics?: ExportMetrics | null;
	importMetrics?: ImportMetrics | null;
	validationResult?: ValidationResult | null;
	failedStage?: ValidationResult['failedStage'];
	sourceVerification?: { itemCounts?: Record<string, number>; fluidCounts?: Record<string, number> };
	validationTimeout?: ReturnType<typeof setTimeout> | null;
	armedValidationTimeoutMs?: number | null;
	phases?: Record<string, PhaseRecord>;
	metricsRecorded?: boolean;
	passengers?: PassengerManifestEntry[];
}

export interface StoredExport {
	timing?: OperationTiming;
	exportId: string;
	sourceExportId: string;
	platformName: string;
	platformIndex: number | null;
	instanceId: number;
	exportData: Record<string, unknown>;
	exportMetrics: ExportMetrics | null;
	timestamp: number;
	size: number;
}

export interface PersistedTransactionLog {
	transferId: string;
	transferInfo: { [K in keyof ActiveTransfer]?: ActiveTransfer[K] | null } & {
		status: string; sourceRestored?: boolean; restoreIssue?: TransferSummaryModel["restoreIssue"];
	};
	summary: Record<string, unknown> & {
		validation?: ValidationResult | null;
		sourceVerification?: ActiveTransfer["sourceVerification"] | null;
		export?: ExportMetrics | null;
		import?: ImportMetrics | null;
		payload?: PayloadMetrics | null;
		timing?: OperationTiming | null;
	};
	events: TransactionLogEntryModel[];
	savedAt: number;
}

export interface SubscriptionState {
	tree: boolean;
	transfers: boolean;
	logs: boolean;
	transferId: string | null;
}

export interface PendingTransferIntent {
	transferId: string;
	sourceExportId?: string | null;
	sourceInstanceId: number;
	sourcePlatformIndex: number;
	sourcePlatformName: string;
	forceName: string;
	targetInstanceId: number;
	startedAt: number | null;
	exportId: string | null;
	lineage?: string | null;
	lineageGeneration?: number | null;
	rollbackPending?: boolean;
	rollbackReason?: string;
	rollbackValidation?: Pick<ValidationResult, "itemCountMatch" | "fluidCountMatch" | "failedStage" | "mismatchDetails"
		| "cleanup_failed" | "cleanup_error">;
}

export interface IControllerPlugin {
	handlePlatformExport(event: PlatformExportEvent): Promise<void>;
	handleImportOperationCompleteEvent(event: ImportOperationCompleteEvent): Promise<void>;
	recoveryReservations?: Map<number, { epoch: string; mode: PlatformSourceOfTruth; allowAdoption: boolean }>;
	lineagePresence(wanted: Map<number, Set<string>>): Promise<Map<string, { state: "present" } | { state: "absent" } | { state: "unknown"; reason: string }>>;
	lineageRegistry: {
		loadError: string | null;
		get?(lineage: string): LineageEntry | undefined;
		precheckTransfer(commit: TransferCommit): string | null;
		commitTransfer(commit: TransferCommit): Promise<"write" | "noop">;
	};
	pendingStore?: PendingTransferStore;
	pendingTransfers?: Map<string, PendingTransferIntent>;
	persistPendingTransfer(intent: PendingTransferIntent, deferWrite?: boolean): void;
	persistPendingTransfers(requiredTransferId?: string): Promise<boolean>;
	removePendingTransfer(transferId: string, arrivalName?: string, current?: () => boolean): Promise<void>;
	isInstanceOnline(instanceId: number): boolean;
	autoPauseRefusal(instanceId: number, role: "source" | "destination"): Promise<string | null>;
	clusterPauseRefusal?(instanceIds: number[]): string | null;
	clusterPauseHoldsChanged?(): void;
	controller: Pick<Controller, "wsServer" | "sendTo" | "config" | "instances" | "hosts">;
	logger: {
		info(msg: string): void;
		warn(msg: string): void;
		error(msg: string): void;
		verbose(msg: string): void;
	};
	gatewayConfig?: {
		appliedPlanetsOf(instanceId: number): string[] | null;
		transferRefusal(sourceInstanceId: number, targetInstanceId: number): string | null;
	};
	platformStorage: Map<string, StoredExport>;
	platformTree: {
		resolvePlatformUid(instanceId: number, platformIndex: number, forceName: string, expectedUid?: string): Promise<string>;
		resolveInstanceName: (instanceId: number) => string | null;
		buildPlatformTree: (forceName?: string) => Promise<{ hosts: unknown[]; unassignedInstances: unknown[] }>;
		resolveTargetInstance: (id: number) => { id: number; instance: unknown } | null;
		requestInstancePlatforms: (instanceId: number, forceName?: string) => Promise<{ platforms: Array<Record<string, unknown>>; autoPause?: boolean; tickPaused?: boolean | null; error: string | null }>;
		findSpaceLocation: (instanceId: number, name: string) => Promise<{ name: string; unlocked: boolean; planet: boolean } | null>;
	};
	activeTransfers: Map<string, ActiveTransfer>;
	surfaceExportSubscriptions: Map<{ send: (event: unknown) => void; user: { checkPermission: (permission: string) => void } }, SubscriptionState>;
	transactionLogs: Map<string, TransactionLogEntryModel[]>;
	persistedTransactionLogs: PersistedTransactionLog[];
	transactionLogPath: string;
	auditLedgerPath: string;
	auditIndex: Map<string, AuditRow>;
	auditRevisions: Map<string, number>;
	recordAuditRow(row: AuditRow): Promise<void>;
	retireQueueAuditRow(queueId: string, canonicalId: string): Promise<void>;
	recordTransferStarted(transfer: ActiveTransfer): Promise<void>;
	transactionLogLoadError: string | null;
	lastTreeForceName: string;
	treeRevision: number;
	transferRevision: number;
	logRevision: number;
	txLogger: {
		getObservedDuration(transfer: ActiveTransfer): number | null;
		rejectObservation(id: string, request: Record<string, unknown>, error: string): Promise<void>;
		beginObservation(id: string): TimingClockContract;
		bindObservation(from: string, to: string): void;
		clock(id: string): TimingClockContract;
		logTransactionEvent(transferId: string, eventType: string, message: string, data?: Record<string, unknown>, atMs?: number | null): void;
		buildTransferSummary(transferId: string, transfer: ActiveTransfer, lastEventAt: number | null): TransferSummaryModel;
		buildTransferInfo(transfer: ActiveTransfer): Record<string, unknown>;
		buildDetailedTransferSummary(transferId: string, transfer: ActiveTransfer, lastEventAt: number | null): Record<string, unknown>;
		getLastEventTimestamp(transferId: string): number | null;
		/** `profile` false writes the detail store only: no audit row and no timing span. */
		persistTransactionLog(transferId: string, profile?: boolean): Promise<void>;
		addArrivalWarnings(transfer: ActiveTransfer, reported: ArrivalWarning[]): boolean;
		archiveRecycledTransferId(transferId: string, startedAt: number | null | undefined): Promise<void>;
		startPhase(transferId: string, phaseName: string): void;
		endPhase(transferId: string, phaseName: string): number;
		buildPhaseSummary(transfer: ActiveTransfer): Record<string, number>;
	};
	subscriptions: {
		emitLogUpdate(transferId: string, event: TransactionLogEntryModel | null): void;
		emitTransferUpdate(transfer: ActiveTransfer): void;
		queueTreeBroadcast(forceName?: string): void;
	};
	persistStorage(): Promise<boolean>;
}

export type OperationOptions = {
	platformUid?: string;
	operationId?: string;
	exportId?: string | null;
	sourceExportId?: string | null;
	artifactSizeBytes?: number | null;
	platformName?: string;
	platformIndex?: number;
	forceName?: string;
	sourceInstanceId?: number;
	sourceInstanceName?: string | null;
	targetInstanceId?: number;
	targetInstanceName?: string | null;
	status?: TransferStatus;
	/** Left out: the operation starts now. Null: the start is unknown. */
	startedAt?: number | null;
	completedAt?: number | null;
	failedAt?: number | null;
	error?: string | null;
	payloadMetrics?: Record<string, unknown> | null;
	exportMetrics?: Record<string, unknown> | null;
	importMetrics?: Record<string, unknown> | null;
	phases?: Record<string, { startMs?: number; endMs?: number; durationMs?: number }>;
	validationResult?: Record<string, unknown> | null;
	sourceVerification?: { itemCounts?: Record<string, number>; fluidCounts?: Record<string, number> } | null;
};
