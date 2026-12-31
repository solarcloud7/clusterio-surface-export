import type { TimingRecord } from "../timing.js";
import { APPLIED_PLANETS_SCHEMA as SHARED_APPLIED_PLANETS_SCHEMA } from "../planets.js";
export type { GatewayLinkPair } from "../gateway-links.js";
export type {
	ArrivalWarning,
	HostNodeModel,
	InstanceNodeModel,
	PlatformModel,
	StoredExportSummaryModel,
	TransactionLogEntryModel,
	TransferSummaryModel,
	ExportMetrics,
	ImportMetrics,
	PayloadMetrics,
	ValidationResult,
	ResolvedGatewayTarget,
	ResolvedGateway,
	PassengerCarry,
	PassengerManifestEntry,
	AuditRow,
	GatewayListingResponse,
	FileProblemModel,
} from "../dto.js";
export {
	GATEWAY_PREFIX,
	ONE_GATE_NAME,
	ONE_GATE_NAMES,
} from "../dto.js";

export const PLUGIN_NAME = "surface_export";
export type JsonSchema = Record<string, unknown>;

export class OperationTimingEvent {
	declare ["constructor"]: typeof OperationTimingEvent;
	static plugin = PLUGIN_NAME;
	static type = "event" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = { type: "object", properties: { record: { type: "object" } }, required: ["record"], additionalProperties: false };
	constructor(public record: TimingRecord) {}
	static fromJSON(json: { record: TimingRecord }) { return new this(json.record); }
}


export const PERMISSIONS = {
	LIST_EXPORTS: `${PLUGIN_NAME}.exports.list`,
	TRANSFER_EXPORTS: `${PLUGIN_NAME}.exports.transfer`,
	UI_VIEW: `${PLUGIN_NAME}.ui.view`,
	VIEW_LOGS: `${PLUGIN_NAME}.logs.view`,
	RECOVERY_RESOLVE: `${PLUGIN_NAME}.recovery.resolve`,
} as const;


export interface SimpleResponse {
	success: boolean;
	error?: string;
}

export const SIMPLE_RESPONSE = {
	jsonSchema: { type: "object", properties: { success: { type: "boolean" }, error: { type: "string" } }, required: ["success"] } as JsonSchema,
	fromJSON(json: unknown) { return json as SimpleResponse; },
};


export const APPLIED_PLANETS_SCHEMA = SHARED_APPLIED_PLANETS_SCHEMA as unknown as JsonSchema;
export const LINEAGE_SCHEMA = { type: "string", maxLength: 200, pattern: "^lineage:[^:\\s]+:[1-9][0-9]*$" };

export const PASSENGER_MANIFEST_SCHEMA: JsonSchema = {
	type: "array",
	items: {
		type: "object",
		properties: {
			name: { type: "string" },
			items: { type: "array", items: { type: "object" } },
		},
		required: ["name"],
	},
};


export const SOURCE_TRANSFER_LOCK_STATES = [
	"pre_commit",
	"committed",
	"source_gone_matching_transfer",
	"unknown/offline",
	"identity_mismatch",
	"unlocked",
] as const;
export type SourceTransferLockState = typeof SOURCE_TRANSFER_LOCK_STATES[number];
export interface SourceTransferLockStateResponse {
	state: SourceTransferLockState;
	transferId: string | null;
	error: string | null;
}


export type ExportVerification = {
	item_counts?: Record<string, number>;
	fluid_counts?: Record<string, number>;
};

export type ExportStats = {
	entity_count?: number;
	tile_count?: number;
};

export type ExportData = {
	platform_uid?: string;
	purpose?: string;
	lineage?: string;
	generation?: number;
	_lineage?: string;
	_lineageGeneration?: number;
	force_name?: string;
	compressed?: boolean;
	compression?: string;
	payload?: string;
	stats?: ExportStats;
	verification?: ExportVerification;
	platform?: { force?: string };
	platform_name?: string;
	_transferId?: string;
	_sourceInstanceId?: number;
	_operationId?: string;
	[extra: string]: unknown;
};

export type ExportResult = { success: boolean; exportId?: string; admissionUncertain?: boolean; error?: string };

export type ImportResult = { success: boolean; error?: string; jobId?: string; epoch?: string; attemptId?: string; admissionUncertain?: boolean };
