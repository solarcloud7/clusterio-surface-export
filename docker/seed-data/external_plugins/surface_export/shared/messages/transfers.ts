import type { ArrivalWarning, PassengerManifestEntry, ValidationResult } from "../dto.js";
import { DESTINATION_GATE_FAILURE_CODES, type DestinationGateFailureCode } from "../destination-gate.js";
export { DESTINATION_GATE_FAILURE_CODES, type DestinationGateFailureCode } from "../destination-gate.js";
import { LINEAGE_SCHEMA, PASSENGER_MANIFEST_SCHEMA, PERMISSIONS, PLUGIN_NAME, SIMPLE_RESPONSE, SOURCE_TRANSFER_LOCK_STATES, type JsonSchema, type SimpleResponse, type SourceTransferLockStateResponse } from "./common.js";

export class JobsStatusRequest {
	declare ["constructor"]: typeof JobsStatusRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object", properties: {jobs: {type: "array", maxItems: 100, items: {
			type: "object", properties: {jobId: {type: "string"}, operationId: {type: "string"}}, additionalProperties: false,
		}}}, required: ["jobs"], additionalProperties: false,
	};
	constructor(readonly jobs: import("../job-status.js").JobReference[]) {}
	static fromJSON(json: {jobs: import("../job-status.js").JobReference[]}) { return new JobsStatusRequest(json.jobs); }
	static Response = {
		jsonSchema: {type: "object", properties: {version: {type: "number"}, epoch: {type: "string"}, observedTick: {type: "number"}, jobs: {type: "array", items: {type: "object"}}}, required: ["version", "epoch", "jobs"]} as JsonSchema,
		fromJSON(json: unknown) { return json as import("../job-status.js").JobStatusBatch; },
	};
}


export class TransferPlatformRequest {
	declare ["constructor"]: typeof TransferPlatformRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = ["control", "instance"] as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.TRANSFER_EXPORTS;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			exportId: { type: "string" },
			targetInstanceId: { type: "integer" },
			sourceInstanceId: { type: ["integer", "null"], default: null },
			sourceExportId: { type: ["string", "null"], default: null },
		},
		required: ["exportId", "targetInstanceId"],
		additionalProperties: false,
	};

	exportId: string;
	targetInstanceId: number;
	sourceInstanceId: number | null;
	sourceExportId: string | null;

	constructor(json: { exportId: string; targetInstanceId: number; sourceInstanceId?: number | null; sourceExportId?: string | null }) {
		this.exportId = json.exportId;
		this.targetInstanceId = json.targetInstanceId;
		this.sourceInstanceId = Number.isInteger(json.sourceInstanceId) ? (json.sourceInstanceId as number) : null;
		this.sourceExportId = json.sourceExportId ?? null;
	}

	static fromJSON(json: { exportId: string; targetInstanceId: number; sourceInstanceId?: number | null; sourceExportId?: string | null }) { return new TransferPlatformRequest(json); }

	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, error: { type: "string" }, transferId: { type: "string" }, message: { type: "string" }, safeToUnlockSource: { type: "boolean" } }, required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) { return json as SimpleResponse & { transferId?: string; message?: string; safeToUnlockSource?: boolean }; },
	};
}

export class StartPlatformTransferRequest {
	declare ["constructor"]: typeof StartPlatformTransferRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.TRANSFER_EXPORTS;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			platformName: { type: "string", maxLength: 500 },
			sourceInstanceId: { type: "integer" },
			sourcePlatformIndex: { type: "integer" },
			sourcePlatformUid: { type: "string", minLength: 1 },
			targetInstanceId: { type: "integer" },
			forceName: { type: "string", default: "player" },
			targetPlanet: { type: ["string", "null"], default: null },
		},
		required: ["sourceInstanceId", "sourcePlatformIndex", "targetInstanceId"],
		additionalProperties: false,
	};

	platformName?: string;
	sourceInstanceId: number;
	sourcePlatformIndex: number;
	sourcePlatformUid?: string;
	targetInstanceId: number;
	forceName: string;
	targetPlanet: string | null;

	constructor(json: { sourcePlatformUid?: string; platformName?: string; sourceInstanceId: number; sourcePlatformIndex: number; targetInstanceId: number; forceName?: string; targetPlanet?: string | null }) {
		this.platformName = json.platformName;
		this.sourceInstanceId = json.sourceInstanceId;
		this.sourcePlatformIndex = json.sourcePlatformIndex;
		this.sourcePlatformUid = json.sourcePlatformUid;
		this.targetInstanceId = json.targetInstanceId;
		this.forceName = json.forceName || "player";
		this.targetPlanet = json.targetPlanet ?? null;
	}

	static fromJSON(json: { sourcePlatformUid?: string; platformName?: string; sourceInstanceId: number; sourcePlatformIndex: number; targetInstanceId: number; forceName?: string; targetPlanet?: string | null }) {
		return new StartPlatformTransferRequest(json);
	}

	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, error: { type: "string" }, transferId: { type: "string" }, exportId: { type: "string" }, message: { type: "string" }, safeToUnlockSource: { type: "boolean" } }, required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) { return json as SimpleResponse & { transferId?: string; exportId?: string; message?: string; safeToUnlockSource?: boolean }; },
	};
}


export class TransferValidationEvent {
	declare ["constructor"]: typeof TransferValidationEvent;
	static plugin = PLUGIN_NAME;
	static type = "event" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			transferId: { type: "string" },
			platformName: { type: "string" },
			sourceInstanceId: { type: "integer" },
			success: { type: "boolean" },
			validation: { type: "object" },
			metrics: { type: "object" },
		},
		required: ["transferId", "platformName", "sourceInstanceId", "success"],
		additionalProperties: false,
	};

	transferId: string;
	platformName: string;
	sourceInstanceId: number;
	success: boolean;
	validation?: ValidationResult;
	metrics?: Record<string, unknown>;

	constructor(json: { transferId: string; platformName: string; sourceInstanceId: number; success: boolean; validation?: ValidationResult; metrics?: Record<string, unknown> }) {
		this.transferId = json.transferId;
		this.platformName = json.platformName;
		this.sourceInstanceId = json.sourceInstanceId;
		this.success = json.success;
		this.validation = json.validation;
		this.metrics = json.metrics;
	}

	static fromJSON(json: { transferId: string; platformName: string; sourceInstanceId: number; success: boolean; validation?: ValidationResult; metrics?: Record<string, unknown> }) {
		return new TransferValidationEvent(json);
	}
}

export class ImportOperationCompleteEvent {
	declare ["constructor"]: typeof ImportOperationCompleteEvent;
	static plugin = PLUGIN_NAME;
	static type = "event" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			operationId: { type: "string" },
			platformName: { type: "string" },
			instanceId: { type: "integer" },
			success: { type: "boolean" },
			error: { type: ["string", "null"] },
			failedStage: { type: ["string", "null"] },
			cleanupFailed: { type: "boolean" },
			// Accept and ignore this retired field while servers of 0.13.0-beta.5 can still send it.
			destinationPreserved: { type: "boolean" },
			durationTicks: { type: ["integer", "null"] },
			entityCount: { type: ["integer", "null"] },
			metrics: { type: ["object", "null"] },
			validation: { type: ["object", "null"] },
		},
		required: ["operationId", "platformName", "instanceId", "success"],
		additionalProperties: false,
	};

	operationId: string;
	platformName: string;
	instanceId: number;
	success: boolean;
	error: string | null;
	failedStage: string | null;
	cleanupFailed: boolean;
	durationTicks: number | null;
	entityCount: number | null;
	metrics: Record<string, unknown> | null;
	validation: ValidationResult | null;

	constructor(json: { operationId: string; platformName: string; instanceId: number; success: boolean; error?: string | null; failedStage?: string | null; cleanupFailed?: boolean; durationTicks?: number | null; entityCount?: number | null; metrics?: Record<string, unknown> | null; validation?: ValidationResult | null }) {
		this.operationId = json.operationId;
		this.platformName = json.platformName;
		this.instanceId = json.instanceId;
		this.success = json.success;
		this.error = json.error ?? null;
		this.failedStage = json.failedStage ?? null;
		this.cleanupFailed = json.cleanupFailed === true;
		this.durationTicks = json.durationTicks ?? null;
		this.entityCount = json.entityCount ?? null;
		this.metrics = json.metrics ?? null;
		this.validation = json.validation ?? null;
	}

	static fromJSON(json: { operationId: string; platformName: string; instanceId: number; success: boolean; error?: string | null; failedStage?: string | null; cleanupFailed?: boolean; durationTicks?: number | null; entityCount?: number | null; metrics?: Record<string, unknown> | null; validation?: ValidationResult | null }) {
		return new ImportOperationCompleteEvent(json);
	}
}

const ARRIVAL_WARNINGS_SCHEMA: JsonSchema = { type: "array", items: { type: "object", properties: {
	code: { type: "string" }, count: { type: "integer" }, text: { type: "string" } }, required: ["code", "count", "text"] } };

export class DestinationTransferGateRequest {
	declare ["constructor"]: typeof DestinationTransferGateRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { transferId: { type: "string" }, action: { enum: ["verify", "go_live", "discard"] }, passengers: PASSENGER_MANIFEST_SCHEMA },
		required: ["transferId", "action"], additionalProperties: false,
	};
	transferId: string;
	action: "verify" | "go_live" | "discard";
	passengers?: PassengerManifestEntry[];
	constructor(json: { transferId: string; action: "verify" | "go_live" | "discard"; passengers?: PassengerManifestEntry[] }) {
		this.transferId = json.transferId;
		this.action = json.action;
		this.passengers = json.passengers;
	}
	static fromJSON(json: { transferId: string; action: "verify" | "go_live" | "discard"; passengers?: PassengerManifestEntry[] }) { return new DestinationTransferGateRequest(json); }
	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, error: { type: "string" },
			code: { enum: [...DESTINATION_GATE_FAILURE_CODES] },
			lineage: LINEAGE_SCHEMA, generation: { type: "integer", minimum: 1 }, localCopy: { type: "boolean" }, arrivalName: { type: "string" }, warnings: ARRIVAL_WARNINGS_SCHEMA }, required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) { return json as SimpleResponse & { code?: DestinationGateFailureCode; lineage?: string; generation?: number; localCopy?: boolean; arrivalName?: string; warnings?: ArrivalWarning[] }; },
	};
}

/** What the game found out some ticks after a release. A request and not an event: the server keeps it until the controller has it. */
export class ArrivalWarningsRequest {
	declare ["constructor"]: typeof ArrivalWarningsRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = {
		type: "object", properties: { transferId: { type: "string" }, warnings: ARRIVAL_WARNINGS_SCHEMA },
		required: ["transferId", "warnings"], additionalProperties: false,
	};
	transferId: string;
	warnings: ArrivalWarning[];
	constructor(json: { transferId: string; warnings: ArrivalWarning[] }) { this.transferId = json.transferId; this.warnings = json.warnings; }
	static fromJSON(json: { transferId: string; warnings: ArrivalWarning[] }) { return new ArrivalWarningsRequest(json); }
	static Response = SIMPLE_RESPONSE;
}

export class DeleteSourcePlatformRequest {
	declare ["constructor"]: typeof DeleteSourcePlatformRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			platformIndex: { type: "integer" },
			platformName: { type: "string" },
			forceName: { type: "string", default: "player" },
			exportId: { type: ["string", "null"], default: null },
		},
		required: ["platformIndex", "platformName"],
		additionalProperties: false,
	};

	platformIndex: number;
	platformName: string;
	forceName: string;
	exportId: string | null;

	constructor(json: { platformIndex: number; platformName: string; forceName?: string; exportId?: string | null }) {
		this.platformIndex = json.platformIndex;
		this.platformName = json.platformName;
		this.forceName = json.forceName || "player";
		this.exportId = json.exportId ?? null;
	}

	static fromJSON(json: { platformIndex: number; platformName: string; forceName?: string; exportId?: string | null }) { return new DeleteSourcePlatformRequest(json); }

	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, error: { type: "string" }, passengers: PASSENGER_MANIFEST_SCHEMA }, required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) { return json as SimpleResponse & { passengers?: PassengerManifestEntry[] }; },
	};
}


export class UnlockSourcePlatformRequest {
	declare ["constructor"]: typeof UnlockSourcePlatformRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			platformIndex: { type: "integer" },
			operationId: { type: "string" },
			platformName: { type: ["string", "null"] },
			forceName: { type: "string", default: "player" },
		},
		required: ["platformIndex"],
		additionalProperties: false,
	};

	operationId?: string;
	platformIndex: number;
	platformName: string | null;
	forceName: string;

	constructor(json: { operationId?: string; platformIndex: number; platformName?: string | null; forceName?: string }) {
		this.operationId = json.operationId;
		this.platformIndex = json.platformIndex;
		this.platformName = json.platformName ?? null;
		this.forceName = json.forceName || "player";
	}

	static fromJSON(json: { operationId?: string; platformIndex: number; platformName?: string | null; forceName?: string }) { return new UnlockSourcePlatformRequest(json); }

	static Response = SIMPLE_RESPONSE;
}

export class GetSourceTransferLockStateRequest {
	declare ["constructor"]: typeof GetSourceTransferLockStateRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			transferId: { type: "string" },
			platformIndex: { type: "integer" },
			platformName: { type: "string" },
			forceName: { type: "string", default: "player" },
		},
		required: ["transferId", "platformIndex", "platformName"],
		additionalProperties: false,
	};

	transferId: string;
	platformIndex: number;
	platformName: string;
	forceName: string;

	constructor(json: { transferId: string; platformIndex: number; platformName: string; forceName?: string }) {
		this.transferId = json.transferId;
		this.platformIndex = json.platformIndex;
		this.platformName = json.platformName;
		this.forceName = json.forceName || "player";
	}

	static fromJSON(json: { transferId: string; platformIndex: number; platformName: string; forceName?: string }) { return new GetSourceTransferLockStateRequest(json); }

	static Response = {
		jsonSchema: {
			type: "object",
			properties: {
				state: { enum: SOURCE_TRANSFER_LOCK_STATES },
				transferId: { type: ["string", "null"] },
				error: { type: ["string", "null"] },
			},
			required: ["state"],
			additionalProperties: false,
		} as JsonSchema,
		fromJSON(json: unknown) { return json as SourceTransferLockStateResponse; },
	};
}
export class TransferStatusUpdate {
	declare ["constructor"]: typeof TransferStatusUpdate;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			transferId: { type: "string" },
			platformName: { type: "string" },
			message: { type: "string" },
			color: { type: ["string", "null"] },
		},
		required: ["transferId", "platformName", "message"],
		additionalProperties: false,
	};

	transferId: string;
	platformName: string;
	message: string;
	color: string | null;

	constructor(json: { transferId: string; platformName: string; message: string; color?: string | null }) {
		this.transferId = json.transferId;
		this.platformName = json.platformName;
		this.message = json.message;
		this.color = json.color || null;
	}

	static fromJSON(json: { transferId: string; platformName: string; message: string; color?: string | null }) {
		return new TransferStatusUpdate(json);
	}

	static Response = SIMPLE_RESPONSE;
}

export class ReadEntityEvidenceRequest {
	declare ["constructor"]: typeof ReadEntityEvidenceRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = { type: "object", properties: {
		transferId: { type: "string" }, file: { type: "string", maxLength: 512 }, tick: { type: "integer", minimum: 0 },
	}, required: ["transferId", "file", "tick"], additionalProperties: false };
	constructor(public transferId: string, public file: string, public tick: number) {}
	static fromJSON(json: { transferId: string; file: string; tick: number }) { return new ReadEntityEvidenceRequest(json.transferId, json.file, json.tick); }
	static Response = {
		jsonSchema: { type: "object", properties: { status: { enum: ["available", "unavailable"] }, file: { type: "string" }, rows: { type: "array" }, totalRows: { type: "integer" }, truncated: { type: "boolean" }, reason: { type: "string" } }, required: ["status", "file", "rows", "totalRows", "truncated"] } as JsonSchema,
		fromJSON(json: unknown) { return json as import("../entity-evidence.js").EntityEvidence; },
	};
}


export class PlatformStateChangedEvent {
	declare ["constructor"]: typeof PlatformStateChangedEvent;
	static plugin = PLUGIN_NAME;
	static type = "event" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			instanceId: { type: "integer" },
			platformName: { type: "string" },
			forceName: { type: "string" },
		},
		required: ["instanceId", "platformName", "forceName"],
		additionalProperties: false,
	};

	instanceId: number;
	platformName: string;
	forceName: string;

	constructor(json: { instanceId: number; platformName: string; forceName: string }) {
		this.instanceId = json.instanceId;
		this.platformName = json.platformName;
		this.forceName = json.forceName;
	}

	static fromJSON(json: { instanceId: number; platformName: string; forceName: string }) {
		return new PlatformStateChangedEvent(json);
	}
}

