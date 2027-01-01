import type {
	JsonObject,
	FileProblemModel,
	HostNodeModel,
	InstanceNodeModel,
	TransferSummaryModel,
} from "../../shared/dto.js";

export type { JsonObject, HostNodeModel, InstanceNodeModel };
export type { PlatformModel } from "../../shared/dto.js";
export type { ExportMetrics, ImportMetrics, PayloadMetrics, ValidationResult } from "../../shared/dto.js";

export type LogEvent = {
	[key: string]: unknown;
	timestampMs?: number;
	eventType?: string;
	message?: string;
};

export type { SpanKind, TimelineRow, TimelineAttribution } from "../../shared/transfer-timeline.js";
import type { TimelineRow } from "../../shared/transfer-timeline.js";

export type GanttRowInput = TimelineRow;

export interface GanttRow extends GanttRowInput {
	ganttStartPct: number;
	ganttWidthPct: number;
}

export type PlatformTreeState = {
	forceName: string;
	hosts: HostNodeModel[];
	unassignedInstances: InstanceNodeModel[];
	fileProblems: FileProblemModel[];
	revision: number;
	generatedAt: number;
};

export type TransferSummary = Partial<TransferSummaryModel> & {
	transferId: string;
};

export type LogDetail = {
	transferInfo?: JsonObject | null;
	summary?: JsonObject | null;
	events: Array<LogEvent>;
	detailRetained?: boolean;
	/** The file with the details could not be read. They may still be in it. */
	detailUnreadable?: string;
};

export type LiveStatus = "live" | "reconnecting" | "offline" | "degraded";

export type QuarantineListing = {
	conflicts: import("../../shared/lineage-resolution.js").ConflictEntry[];
	unavailable: Array<{ instanceId: number; reason: string }>;
	error: string | null;
};

export type SurfaceExportState = {
	quarantine: QuarantineListing | null;
	tree: PlatformTreeState | null;
	loadingTree: boolean;
	treeError: string | null;
	transferSummaries: TransferSummary[];
	logDetails: Record<string, LogDetail>;
	lastTreeRevision: number;
	lastTransferRevision: number;
	lastLogRevision: number;
	canViewLogs: boolean;
	liveStatus: LiveStatus;
	liveError: string | null;
};

export type SurfaceExportPlugin = {
	getState(): SurfaceExportState;
	onUpdate(callback: () => void): void;
	offUpdate(callback: () => void): void;
	getStoredExport(exportId: string): Promise<JsonObject>;
	exportPlatformForDownload(payload: { sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; forceName?: string }): Promise<JsonObject>;
	importUploadedExport(payload: import("../../messages.js").ImportUploadedExportOptions): Promise<JsonObject>;
	importBlueprint(payload: import("../../messages.js").ImportBlueprintOptions): Promise<JsonObject>;
	startTransfer(payload: { platformName?: string; sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; targetInstanceId: number; forceName?: string; targetPlanet?: string | null }): Promise<JsonObject>;
	loadTransactionLog(transferId: string): Promise<void>;
	closeUnknownUpload(operationId: string): Promise<import("../../messages.js").SimpleResponse>;
	refreshSnapshots?(): Promise<void>;
	getGatewayLinks?(): Promise<import("../../shared/dto.js").GatewayListingResponse>;
	getLocationIcon?(payload: { name: string; instanceId?: number | null; modPackId?: number | null }): Promise<import("../../messages.js").LocationIconResponse>;
	setGatewayLinks?(payload: { link: import("../../shared/gateway-links.js").GatewayLinkPair[]; unlink: import("../../shared/gateway-links.js").GatewayLinkPair[] }):
		Promise<import("../../messages.js").SimpleResponse>;
	listLineageConflicts?(): Promise<ReturnType<typeof import("../../messages.js").ListLineageConflictsRequest.Response.fromJSON>>;
	refreshQuarantine?(): Promise<void>;
	watchQuarantine?(callback: () => void): () => void;
	resolvePlatformLineage?(payload: { instanceId: number; platformIndex: number; platformUid: string;
		action: import("../../shared/lineage-resolution.js").ResolutionAction; requestId: string }): Promise<ReturnType<typeof import("../../messages.js").ResolvePlatformLineageRequest.Response.fromJSON>>;
	abandonPlatformResolution?(requestId: string): Promise<ReturnType<typeof import("../../messages.js").AbandonPlatformResolutionRequest.Response.fromJSON>>;
};
