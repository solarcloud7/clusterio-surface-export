import type { StoredExportSummaryModel } from "../dto.js";
import { MAX_BLUEPRINT_CHARS, MAX_PLATFORM_NAME_CHARS, type BlueprintImportReport, type BlueprintImportStep } from "../blueprint-import.js";
import { PERMISSIONS, PLUGIN_NAME, SIMPLE_RESPONSE, type ExportData, type ExportMetrics, type ImportResult, type JsonSchema, type SimpleResponse } from "./common.js";

export class ExportPlatformRequest {
	declare ["constructor"]: typeof ExportPlatformRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = ["controller", "instance"] as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			platformIndex: { type: "integer" },
			platformUid: { type: "string", minLength: 1 },
			operationId: { type: "string" },
			forceName: { type: "string", default: "player" },
			targetInstanceId: { type: ["integer", "null"], default: null },
		},
		required: ["platformIndex"],
		additionalProperties: false,
	};

	operationId?: string;
	platformIndex: number;
	platformUid?: string;
	forceName: string;
	targetInstanceId: number | null;

	constructor(json: { platformUid?: string; operationId?: string; platformIndex: number; forceName?: string; targetInstanceId?: number | null }) {
		this.operationId = json.operationId;
		this.platformIndex = json.platformIndex;
		this.platformUid = json.platformUid;
		this.forceName = json.forceName || "player";
		this.targetInstanceId = json.targetInstanceId ?? null;
	}

	static fromJSON(json: { platformUid?: string; operationId?: string; platformIndex: number; forceName?: string; targetInstanceId?: number | null }) {
		return new ExportPlatformRequest(json);
	}

	static Response = {
		jsonSchema: {
			type: "object",
			properties: {
				success: { type: "boolean" },
				exportId: { type: "string" },
				admissionUncertain: { type: "boolean" },
				error: { type: "string" },
			},
			required: ["success"],
		} as JsonSchema,
		fromJSON(json: unknown) { return json as SimpleResponse & { exportId?: string }; },
	};
}


/** Closes an upload that waits for a result nobody has any more. The history keeps it as "unknown", and a late result is still accepted. */
export class CloseUnknownUploadRequest {
	declare ["constructor"]: typeof CloseUnknownUploadRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.RECOVERY_RESOLVE;
	static jsonSchema: JsonSchema = {
		type: "object", properties: { operationId: { type: "string", minLength: 1, maxLength: 200 } }, required: ["operationId"], additionalProperties: false,
	};
	operationId: string;
	constructor(json: { operationId: string }) { this.operationId = json.operationId; }
	static fromJSON(json: { operationId: string }) { return new CloseUnknownUploadRequest(json); }
	static Response = SIMPLE_RESPONSE;
}


export class GetStoredExportRequest {
	declare ["constructor"]: typeof GetStoredExportRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.LIST_EXPORTS;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { exportId: { type: "string" } },
		required: ["exportId"],
		additionalProperties: false,
	};

	exportId: string;

	constructor(json: { exportId: string }) {
		this.exportId = json.exportId;
	}

	static fromJSON(json: { exportId: string }) { return new GetStoredExportRequest(json); }

	static Response = {
		jsonSchema: {
			type: "object",
			properties: {
				success: { type: "boolean" },
				error: { type: "string" },
				exportId: { type: "string" },
				platformName: { type: "string" },
				instanceId: { type: "integer" },
				timestamp: { type: "number" },
				size: { type: "integer" },
				exportData: { type: "object" },
			},
			required: ["success"],
		} as JsonSchema,
		fromJSON(json: unknown) {
			return json as SimpleResponse & {
				exportId?: string; platformName?: string; instanceId?: number;
				timestamp?: number; size?: number; exportData?: Record<string, unknown>;
			};
		},
	};
}

export type ImportUploadedExportOptions = {
	targetInstanceId: number;
	exportData: Record<string, unknown>;
	restoreExportId?: string | null;
	restoreRequestId?: string | null;
	forceName?: string;
	platformName?: string | null;
	targetPlanet?: string | null;
};

export class ImportUploadedExportRequest {
	declare ["constructor"]: typeof ImportUploadedExportRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.TRANSFER_EXPORTS;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			targetInstanceId: { type: "integer" },
			exportData: { type: "object" },
			restoreExportId: { type: ["string", "null"], default: null },
			restoreRequestId: { type: ["string", "null"], default: null },
			forceName: { type: "string", default: "player" },
			platformName: { type: ["string", "null"], default: null },
			targetPlanet: { type: ["string", "null"], default: null },
		},
		required: ["targetInstanceId", "exportData"],
		additionalProperties: false,
	};

	targetInstanceId: number;
	exportData: Record<string, unknown>;
	restoreExportId: string | null;
	restoreRequestId: string | null;
	forceName: string;
	platformName: string | null;
	targetPlanet: string | null;

	constructor(json: ImportUploadedExportOptions) {
		this.targetInstanceId = json.targetInstanceId;
		this.exportData = json.exportData;
		this.restoreExportId = json.restoreExportId ?? null;
		this.restoreRequestId = json.restoreRequestId ?? null;
		this.forceName = json.forceName || "player";
		this.platformName = json.platformName ?? null;
		this.targetPlanet = json.targetPlanet ?? null;
	}

	static fromJSON(json: ImportUploadedExportOptions) {
		return new ImportUploadedExportRequest(json);
	}

	static Response = {
		jsonSchema: {
			type: "object",
			properties: {
				success: { type: "boolean" },
				error: { type: "string" },
				platformName: { type: "string" },
				targetInstanceId: { type: "integer" },
				operationId: { type: "string" },
				outcomeUnknown: { type: "boolean" },
			},
			required: ["success"],
		} as JsonSchema,
		fromJSON(json: unknown) { return json as SimpleResponse & { platformName?: string; targetInstanceId?: number; operationId?: string; outcomeUnknown?: boolean }; },
	};
}

export type ImportBlueprintOptions = {
	targetInstanceId: number;
	blueprintString: string;
	platformName?: string | null;
	targetPlanet?: string | null;
};

const BLUEPRINT_IMPORT_RESPONSE = {
	jsonSchema: {
		type: "object",
		properties: {
			success: { type: "boolean" },
			error: { type: "string" },
			failedStep: { type: ["string", "null"] },
			platformName: { type: "string" },
			targetInstanceId: { type: "integer" },
			report: { type: ["object", "null"] },
			outcomeUnknown: { type: "boolean" },
		},
		required: ["success"],
	} as JsonSchema,
	fromJSON(json: unknown) {
		return json as SimpleResponse & { failedStep?: BlueprintImportStep | null; platformName?: string; targetInstanceId?: number; report?: BlueprintImportReport | null; outcomeUnknown?: boolean };
	},
};

export class ImportBlueprintRequest {
	declare ["constructor"]: typeof ImportBlueprintRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.TRANSFER_EXPORTS;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			targetInstanceId: { type: "integer" },
			blueprintString: { type: "string", minLength: 1, maxLength: MAX_BLUEPRINT_CHARS },
			platformName: { type: ["string", "null"], maxLength: MAX_PLATFORM_NAME_CHARS, default: null },
			targetPlanet: { type: ["string", "null"], default: null },
		},
		required: ["targetInstanceId", "blueprintString"],
		additionalProperties: false,
	};

	targetInstanceId: number;
	blueprintString: string;
	platformName: string | null;
	targetPlanet: string | null;

	constructor(json: ImportBlueprintOptions) {
		this.targetInstanceId = json.targetInstanceId;
		this.blueprintString = json.blueprintString;
		this.platformName = json.platformName ?? null;
		this.targetPlanet = json.targetPlanet ?? null;
	}

	static fromJSON(json: ImportBlueprintOptions) {
		return new ImportBlueprintRequest(json);
	}

	static Response = BLUEPRINT_IMPORT_RESPONSE;
}

export class ImportBlueprintPlatformRequest {
	declare ["constructor"]: typeof ImportBlueprintPlatformRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			blueprintString: { type: "string", minLength: 1, maxLength: MAX_BLUEPRINT_CHARS },
			platformName: { type: "string", minLength: 1, maxLength: MAX_PLATFORM_NAME_CHARS },
			targetPlanet: { type: "string", minLength: 1 },
		},
		required: ["blueprintString", "platformName", "targetPlanet"],
		additionalProperties: false,
	};

	blueprintString: string;
	platformName: string;
	targetPlanet: string;

	constructor(json: { blueprintString: string; platformName: string; targetPlanet: string }) {
		this.blueprintString = json.blueprintString;
		this.platformName = json.platformName;
		this.targetPlanet = json.targetPlanet;
	}

	static fromJSON(json: { blueprintString: string; platformName: string; targetPlanet: string }) {
		return new ImportBlueprintPlatformRequest(json);
	}

	static Response = BLUEPRINT_IMPORT_RESPONSE;
}

export class ExportPlatformForDownloadRequest {
	declare ["constructor"]: typeof ExportPlatformForDownloadRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.TRANSFER_EXPORTS;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			sourceInstanceId: { type: "integer" },
			sourcePlatformIndex: { type: "integer" },
			sourcePlatformUid: { type: "string", minLength: 1 },
			forceName: { type: "string", default: "player" },
		},
		required: ["sourceInstanceId", "sourcePlatformIndex"],
		additionalProperties: false,
	};

	sourceInstanceId: number;
	sourcePlatformIndex: number;
	sourcePlatformUid?: string;
	forceName: string;

	constructor(json: { sourcePlatformUid?: string; sourceInstanceId: number; sourcePlatformIndex: number; forceName?: string }) {
		this.sourceInstanceId = json.sourceInstanceId;
		this.sourcePlatformIndex = json.sourcePlatformIndex;
		this.sourcePlatformUid = json.sourcePlatformUid;
		this.forceName = json.forceName || "player";
	}

	static fromJSON(json: { sourcePlatformUid?: string; sourceInstanceId: number; sourcePlatformIndex: number; forceName?: string }) {
		return new ExportPlatformForDownloadRequest(json);
	}

	static Response = GetStoredExportRequest.Response;
}


export class PlatformExportEvent {
	declare ["constructor"]: typeof PlatformExportEvent;
	static plugin = PLUGIN_NAME;
	static type = "event" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			exportId: { type: "string" },
			platformName: { type: "string" },
			platformIndex: { type: ["integer", "null"], default: null },
			instanceId: { type: "integer" },
			exportData: { type: "object" },
			timestamp: { type: "number" },
			exportMetrics: { type: ["object", "null"] },
		},
		required: ["exportId", "platformName", "instanceId", "exportData", "timestamp"],
		additionalProperties: false,
	};

	exportId: string;
	platformName: string;
	platformIndex: number | null;
	instanceId: number;
	exportData: Record<string, unknown>;
	timestamp: number;
	exportMetrics: ExportMetrics | null;

	constructor(json: { exportId: string; platformName: string; platformIndex?: number | null; instanceId: number; exportData: Record<string, unknown>; timestamp: number; exportMetrics?: ExportMetrics | null }) {
		this.exportId = json.exportId;
		this.platformName = json.platformName;
		this.platformIndex = Number.isInteger(json.platformIndex) ? (json.platformIndex as number) : null;
		this.instanceId = json.instanceId;
		this.exportData = json.exportData;
		this.timestamp = json.timestamp;
		this.exportMetrics = json.exportMetrics || null;
	}

	static fromJSON(json: { exportId: string; platformName: string; platformIndex?: number | null; instanceId: number; exportData: Record<string, unknown>; timestamp: number; exportMetrics?: ExportMetrics | null }) {
		return new PlatformExportEvent(json);
	}
}

export class ImportPlatformRequest {
	declare ["constructor"]: typeof ImportPlatformRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = ["controller", "instance"] as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			exportId: { type: "string" },
			exportData: { type: "object" },
			forceName: { type: "string", default: "player" },
			targetPlanet: { type: ["string", "null"], default: null },
		},
		required: ["exportId", "exportData"],
		additionalProperties: false,
	};

	exportId: string;
	exportData: Record<string, unknown>;
	forceName: string;
	targetPlanet: string | null;

	constructor(json: { exportId: string; exportData: Record<string, unknown>; forceName?: string; targetPlanet?: string | null }) {
		this.exportId = json.exportId;
		this.exportData = json.exportData;
		this.forceName = json.forceName || "player";
		this.targetPlanet = json.targetPlanet ?? null;
	}

	static fromJSON(json: { exportId: string; exportData: Record<string, unknown>; forceName?: string; targetPlanet?: string | null }) {
		return new ImportPlatformRequest(json);
	}

	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, error: { type: "string" }, jobId: {type: "string"}, epoch: {type: "string"}, attemptId: {type: "string"}, admissionUncertain: {type: "boolean"} }, required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) { return json as ImportResult & { platformName?: string }; },
	};
}

export class ReadExportRequest {
	declare ["constructor"]: typeof ReadExportRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object", properties: {exportId: {type: "string", minLength: 1}, epoch: {type: "string", minLength: 1}},
		required: ["exportId", "epoch"], additionalProperties: false,
	};
	constructor(readonly exportId: string, readonly epoch: string) {}
	static fromJSON(json: {exportId: string; epoch: string}) { return new ReadExportRequest(json.exportId, json.epoch); }
	static Response = {
		jsonSchema: {type: "object", properties: {success: {type: "boolean"}, error: {type: "string"},
			exportId: {type: "string"}, epoch: {type: "string"}, exportData: {type: "object"}}, required: ["success"]} as JsonSchema,
		fromJSON(json: unknown) { return json as SimpleResponse & {exportId?: string; epoch?: string; exportData?: ExportData}; },
	};
}


export class ListExportsRequest {
	declare ["constructor"]: typeof ListExportsRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.LIST_EXPORTS;
	static jsonSchema: JsonSchema = { type: "object", properties: {}, additionalProperties: false };

	constructor() { }
	static fromJSON() { return new ListExportsRequest(); }

	static Response = {
		jsonSchema: { type: "array", items: { type: "object" } } as JsonSchema,
		fromJSON(json: unknown) { return json as StoredExportSummaryModel[]; },
	};
}

