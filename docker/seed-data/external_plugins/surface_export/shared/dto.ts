export type JsonObject = Record<string, unknown>;

export const GATEWAY_PREFIX = "surfexp_gateway_";

export const ONE_GATE_NAME = `${GATEWAY_PREFIX}hub`;
export const ONE_GATE_NAMES: string[] = [ONE_GATE_NAME];

export interface GatewayListingResponse {
	links: import("./gateway-links.js").GatewayLinkPair[];
	linkError?: string;
}

export interface ResolvedGatewayTarget {
	instanceId: number;
	instanceName: string;
	targetGateway: string;
	online: boolean;
	address?: string;
	planets?: string[];
}

export interface ResolvedGateway {
	gatewayName: string;
	targets: ResolvedGatewayTarget[];
	unlinkedPlanets?: string[];
}

export interface PassengerCarry {
	armor: boolean;
	inventory: boolean;
}

export interface PassengerManifestEntry {
	name: string;
	items?: Record<string, unknown>[];
}

/** Something that could not be put back on the arrived ship after the original was gone. `code` never changes, `text` is a sentence for administrators. */
export interface ArrivalWarning {
	code: string;
	count: number;
	text: string;
}
/** Only the finding survives detail expiry. Absence is not evidence of a match. */
export type RestoreIssue = "differences" | "incomplete";

export function restoreIssue(report: unknown): RestoreIssue | undefined {
	if (report == null) return;
	const { differences, notes } = report as { differences?: number; notes?: unknown };
	if (typeof differences !== "number" || !Number.isSafeInteger(differences) || differences < 0) return "incomplete";
	if (differences > 0) return "differences";
	if (notes !== undefined && (!Array.isArray(notes) || notes.length)) return "incomplete";
}

export interface TransferSummaryModel {
	restoreIssue?: RestoreIssue;
	/** Missing when nothing was lost. The status stays "completed". */
	arrivalWarnings?: ArrivalWarning[];
	lateDestinationCleanup?: boolean;
	sourceRollback?: import("./recovery.js").SourceRollback;
	timingPendingRecovery?: boolean;
	sourceRestored?: boolean;
	jobObservation?: import("./job-status.js").JobObservation;
	queuedRequestId?: string;
	/** Only while the status is "queued": a sentence that names the server and, if known, the ship it is busy with. Null when no server is busy. */
	queueReason?: string | null;
	observedDurationMs?: number | null;
	transferId: string;
	operationType: "transfer" | "export" | "import";
	exportId: string | null;
	artifactSizeBytes: number | null;
	downloadable: boolean;
	restorable?: boolean;
	snapshotTimestamp?: number | null;
	restoreUnavailableReason?: string | null;
	platformName: string;
	sourceInstanceId: number;
	sourceInstanceName: string | null;
	targetInstanceId: number;
	targetInstanceName: string | null;
	status: string;
	startedAt: number | null;
	completedAt: number | null;
	failedAt: number | null;
	error: string | null;
	lastEventAt: number | null;
	registrySource?: "active" | "persisted";
}
/** A file of the controller that it could not read or save. */
export interface FileProblemModel {
	file: string;
	title: string;
	description: string;
	/** While this lasts, no waiting transfer can start. */
	stopsQueue?: boolean;
}
export interface StoredExportSummaryModel {
	exportId: string;
	sourceExportId: string | null;
	platformName: string;
	instanceId: number;
	timestamp: number;
	size: number;
}
export interface TransactionLogEntryModel {
	timestamp: string;
	timestampMs: number;
	elapsedMs: number;
	deltaMs: number;
	eventType: string;
	message: string;
	[key: string]: unknown;
}
export interface PlatformModel {
	platformUid?: string | null;
	lineage?: string | null;
	lineageGeneration?: number | null;
	lockKind?: string | null;
	platformIndex: number;
	platformName: string;
	forceName: string;
	surfaceIndex: number | null;
	surfaceName: string | null;
	entityCount: number;
	isLocked: boolean;
	hasSpaceHub: boolean;
	spaceLocation?: string | null;
	currentTarget?: string | null;
	speed?: number;
	state?: string | null;
	/** Why the game would not send this ship now. Null when it may leave, missing from a server with an older version. */
	transferRefusal?: string | null;
	transferId?: string | null;
	transferStatus?: string;
}
export interface InstanceNodeModel {
	debugMode?: boolean | null;
	autoPause?: boolean;
	recovery?: import("./recovery.js").InstanceRecoveryStatus;
	configuredRecoveryMode?: import("./recovery.js").PlatformSourceOfTruth;
	instanceId: number;
	instanceName: string;
	hostId: number | null;
	gamePort: number | null;
	address: string;
	status: string;
	startedAtMs?: number | null;
	connected: boolean;
	platforms: PlatformModel[];
	platformError: string | null;
	planets: string[] | null;
	modPackId: number | null;
}
export interface HostNodeModel {
	hostId: number;
	hostName: string;
	connected: boolean;
	instances: InstanceNodeModel[];
}


export type AuditRowKind = "start" | "terminal";

export interface AuditRow {
	restoreIssue?: RestoreIssue;
	arrivalWarnings?: ArrivalWarning[];
	lineage?: string;
	lineageGeneration?: number;
	lateDestinationCleanup?: boolean;
	sourceRollback?: import("./recovery.js").SourceRollback;
	timingPendingRecovery?: boolean;
	sourceRestored?: boolean;
	observedDurationMs?: number | null;
	v: number;
	transferId: string;
	rowKind: AuditRowKind;
	savedAt: number;
	operationType: string;
	platformName: string;
	platformIndex: number | null;
	platformUid?: string | null;
	sourceInstanceId: number;
	sourceInstanceName: string | null;
	targetInstanceId: number;
	targetInstanceName: string | null;
	exportId: string | null;
	artifactSizeBytes: number | null;
	status: string;
	startedAt: number | null;
	completedAt: number | null;
	failedAt: number | null;
	lastEventAt: number | null;
	eventCount: number;
	error: string | null;
	errorTruncated?: boolean;
	/** Set only on the last row of a queue marker (request:<uuid>): the canonical transfer it became. */
	supersededBy?: string;
}


export interface ExportMetrics {
	requestExportAndLockMs?: number;
	waitForControllerStoreMs?: number;
	controllerExportPrepTotalMs?: number;
	instanceAsyncExportTicks?: number;
	instanceAsyncExportMs?: number;
	instanceAsyncExportSeconds?: number;
	exportedEntityCount?: number;
	exportedTileCount?: number;
	atomicBeltEntitiesScanned?: number;
	atomicBeltItemStacksCaptured?: number;
	uncompressedPayloadBytes?: number;
	compressedPayloadBytes?: number;
	compressionReductionPct?: number;
	scheduleRecordCount?: number;
	scheduleInterruptCount?: number;
}

export interface ImportMetrics {
	tiles_ticks?: number;
	entities_ticks?: number;
	fluids_ticks?: number;
	belts_ticks?: number;
	state_ticks?: number;
	validation_ticks?: number;
	total_ticks?: number;
	tiles_ms?: number;
	entities_ms?: number;
	fluids_ms?: number;
	belts_ms?: number;
	state_ms?: number;
	validation_ms?: number;
	total_ms?: number;
	tiles_placed: number;
	entities_created: number;
	entities_failed: number;
	entities_skipped?: number;
	entities_mapped?: number;
	fluids_restored: number;
	belt_items_restored: number;
	belt_state_applied?: number;
	belt_state_unmatched?: number;
	belt_state_failed?: number;
	belt_state_merge_discarded?: number;
	belt_state_declined?: number;
	inventory_state_applied?: number;
	inventory_state_declined?: number;
	inventory_state_failed?: number;
	circuits_connected: number;
	copper_pruned?: number;
	proxies_linked?: number;
	linked_belts_connected?: number;
	linked_belts_dropped?: number;
	total_items: number;
	total_fluids: number;
	phaseTicks?: Array<{ name: string; start_tick: number; end_tick: number; ticks_elapsed: number }>;
}

export interface PayloadMetrics {
	isCompressed: boolean;
	compressionType: string;
	payloadSizeKB: number | null;
	entityCount: number;
	tileCount: number;
	uniqueItemTypes: number;
	totalItemCount: number;
	uniqueFluidTypes: number;
	totalFluidVolume: number;
}

export const FAILED_STAGES = ["setup", "items", "fluids", "tiles", "belts", "entities", "cargo_integrity", "destination_hold"] as const;

export interface ValidationResult {
	itemCountMatch: boolean;
	fluidCountMatch: boolean;
	success?: boolean;
	message?: string;
	failedStage?: typeof FAILED_STAGES[number] | null;
	measurementAvailable?: boolean;
	measurementErrors?: string[];
	testForcedFailure?: boolean;
	itemLossByType?: Record<string, { expected: number; actual: number; loss: number }>;
	totalItemLoss?: number;
	entityCount?: number;
	reportedEntityCount?: number;
	mismatchDetails?: string;
	expectedItemCounts?: Record<string, number>;
	actualItemCounts?: Record<string, number>;
	expectedFluidCounts?: Record<string, number>;
	actualFluidCounts?: Record<string, number>;
	tileCountMatch?: boolean;
	expectedTileCounts?: Record<string, number>;
	actualTileCounts?: Record<string, number>;
	tileLossByType?: Record<string, number>;
	hiddenTileLoss?: Record<string, number>;
	tileGains?: Record<string, number>;
	ungeneratedTileChunks?: number;
	entityTypeBreakdown?: Record<string, number>;
	failedEntityLosses?: {
		entity_count: number;
		total_items: number;
		total_fluids: number;
		items: Record<string, number>;
		fluids: Record<string, number>;
		entities: Array<{ name: string; type: string; position?: { x: number; y: number }; items: number; fluids: number }>;
	};
	highTempAggregates?: Record<string, { expectedEnergy: number; actualEnergy: number; reconciled: boolean }>;
	totalExpectedItems?: number;
	totalActualItems?: number;
	totalExpectedFluids?: number;
	totalActualFluids?: number;
	itemTypesExpected?: number;
	itemTypesActual?: number;
	fluidTypesExpected?: number;
	fluidTypesActual?: number;
	fluidReconciliation?: {
		highTempThreshold: number;
		rawFluidDelta: number;
		reconciledLoss: number;
		lowTempLoss: number;
		highTempReconciledLoss: number;
		fluidPreservedPct: number;
		highTempAggregates?: Record<string, { expected: number; actual: number; delta: number; reconciled: boolean; expectedEnergy: number; actualEnergy: number }>;
	};
	droppedFluids?: Record<string, number>;
	writeRejectedFluids?: Record<string, number>;
	/** Historical diagnostic evidence; new transfers use the pre-activation cargo verdict. */
	postActivationReport?: {
		measurementAvailable?: boolean;
		measurementErrors?: string[];
		totalActualItems?: number;
		actualItemCounts?: Record<string, number>;
		totalActualFluids?: number;
		actualFluidCounts?: Record<string, number>;
		fluidReconciliation?: Record<string, unknown>;
	};
	failureBlackBox?: { file: string; tick: number };
	gatewayParked?: boolean;
	cleanup_failed?: boolean;
	cleanup_error?: string;
	/** A restored platform compared with its stored copy. `lines` name the first differences, `notes` what could not be compared. */
	restoreReport?: { differences: number; lines?: string[]; notes?: string[] };
	inventoryOverflowLosses?: {
		total: number;
		items: Record<string, number>;
		entities: Array<{
			name?: string;
			position?: { x?: number; y?: number };
			item?: string;
			quality?: string;
			expected?: number;
			actual?: number;
			lost?: number;
		}>;
	};
}
