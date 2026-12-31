import { APPLIED_PLANETS_SCHEMA, LINEAGE_SCHEMA, PERMISSIONS, PLUGIN_NAME, type JsonSchema, type SimpleResponse } from "./common.js";

export class RecoveryPolicyRequest {
	declare ["constructor"]: typeof RecoveryPolicyRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = {
		type: "object", properties: { instanceId: { type: "integer" }, epoch: { type: "string" }, action: { type: "string" }, planets: APPLIED_PLANETS_SCHEMA },
		required: ["instanceId", "epoch", "action"], additionalProperties: false,
	};
	instanceId: number;
	epoch: string;
	action: string;
	planets?: string[];
	constructor(json: { instanceId: number; epoch: string; action: string; planets?: string[] }) {
		this.instanceId = json.instanceId; this.epoch = json.epoch; this.action = json.action;
		if (json.planets !== undefined) this.planets = json.planets;
	}
	static fromJSON(json: { instanceId: number; epoch: string; action: string; planets?: string[] }) { return new RecoveryPolicyRequest(json); }
	static Response = {
		jsonSchema: { type: "object", properties: { mode: { type: "string" }, allowAdoption: { type: "boolean" },
			protectedSourceIndexes: {type: "array", items: {type: "integer"}} }, required: ["mode", "allowAdoption"] } as JsonSchema,
		fromJSON(json: unknown) { return json as { mode: import("../recovery.js").PlatformSourceOfTruth; allowAdoption: boolean; protectedSourceIndexes?: number[] }; },
	};
}


const PLATFORM_FACTS_SCHEMA = {
	type: "object",
	properties: {
		platformIndex: { type: "integer" }, platformUid: { type: ["string", "null"] }, hadIdentity: { type: "boolean" },
		lineage: { anyOf: [LINEAGE_SCHEMA, { type: "null" }] }, generation: { type: ["integer", "null"], minimum: 0 },
		hubUnitNumber: { type: ["integer", "null"] }, surfaceIndex: { type: ["integer", "null"] },
		platformName: { type: ["string", "null"] }, forceName: { type: ["string", "null"] }, lockKind: { type: ["string", "null"] },
		jobOwns: { type: "boolean" }, journalUidMatch: { type: "boolean" }, journalHubMatch: { type: "boolean" }, protected: { type: "boolean" },
	},
	required: ["platformIndex", "platformUid", "hadIdentity", "lineage", "generation", "hubUnitNumber", "surfaceIndex",
		"platformName", "forceName", "lockKind", "jobOwns", "journalUidMatch", "journalHubMatch", "protected"],
	additionalProperties: false,
};

export class LineageClassifyRequest {
	declare ["constructor"]: typeof LineageClassifyRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { instanceId: { type: "integer" }, epoch: { type: "string" }, platforms: { type: "array", maxItems: 500, items: PLATFORM_FACTS_SCHEMA } },
		required: ["instanceId", "epoch", "platforms"], additionalProperties: false,
	} as JsonSchema;
	instanceId: number;
	epoch: string;
	platforms: import("../lineage.js").PlatformFacts[];
	constructor(json: { instanceId: number; epoch: string; platforms: import("../lineage.js").PlatformFacts[] }) {
		this.instanceId = json.instanceId; this.epoch = json.epoch; this.platforms = json.platforms;
	}
	static fromJSON(json: { instanceId: number; epoch: string; platforms: import("../lineage.js").PlatformFacts[] }) { return new LineageClassifyRequest(json); }
	static Response = {
		jsonSchema: { type: "object", properties: { verdicts: { type: "array", maxItems: 500, items: { type: "object" } } }, required: ["verdicts"] } as JsonSchema,
		fromJSON(json: unknown) { return json as { verdicts: import("../lineage.js").LineageVerdict[] }; },
	};
}

export class LineagePresenceRequest {
	declare ["constructor"]: typeof LineagePresenceRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object", properties: { lineages: { type: "array", maxItems: 500, items: LINEAGE_SCHEMA } },
		required: ["lineages"], additionalProperties: false,
	} as JsonSchema;
	lineages: string[];
	constructor(json: { lineages: string[] }) { this.lineages = json.lineages; }
	static fromJSON(json: { lineages: string[] }) { return new LineagePresenceRequest(json); }
	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, epoch: { type: "string" }, error: { type: "string" },
			lineages: { type: "array", items: { type: "object", properties: { lineage: LINEAGE_SCHEMA, present: { type: "boolean" },
				generation: { type: "integer" }, held: { type: "boolean" }, platformIndex: { type: "integer" }, platformUid: { type: "string" },
				platformName: { type: "string" }, forceName: { type: "string" }, passengers: { type: "integer", minimum: 0 } },
				required: ["lineage", "present"] } } }, required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) { return json as { success: boolean; epoch?: string; error?: string; lineages?: Array<{ lineage: string; present: boolean; generation?: number; held?: boolean; platformIndex?: number; platformUid?: string; platformName?: string; forceName?: string; passengers?: number }> }; },
	};
}

const REQUEST_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$";

export class ListLineageConflictsRequest {
	declare ["constructor"]: typeof ListLineageConflictsRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.UI_VIEW;
	static jsonSchema: JsonSchema = {
		type: "object", properties: { instanceId: { type: ["integer", "null"] } }, additionalProperties: false,
	};
	instanceId: number | null;
	constructor(json: { instanceId?: number | null } = {}) { this.instanceId = json.instanceId ?? null; }
	static fromJSON(json: { instanceId?: number | null }) { return new ListLineageConflictsRequest(json); }
	static Response = {
		jsonSchema: { type: "object", properties: { conflicts: { type: "array", items: { type: "object" } },
			unavailable: { type: "array", items: { type: "object" } }, resolutions: { type: "array", items: { type: "object" } } },
		required: ["conflicts", "unavailable", "resolutions"] } as JsonSchema,
		fromJSON(json: unknown) {
			return json as { conflicts: import("../lineage-resolution.js").ConflictEntry[];
				unavailable: Array<{ instanceId: number; reason: string }>;
				resolutions: import("../lineage-resolution.js").PublicResolutionRecord[] };
		},
	};
}

export class ResolvePlatformLineageRequest {
	declare ["constructor"]: typeof ResolvePlatformLineageRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.RECOVERY_RESOLVE;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			instanceId: { type: "integer" }, platformIndex: { type: "integer", minimum: 1 }, platformUid: { type: "string", minLength: 1 },
			action: { enum: ["keep_this", "keep_other", "adopt", "stale_copy", "new_platform", "release"] },
			requestId: { type: "string", pattern: REQUEST_ID_PATTERN },
		},
		required: ["instanceId", "platformIndex", "platformUid", "action", "requestId"], additionalProperties: false,
	};
	instanceId: number;
	platformIndex: number;
	platformUid: string;
	action: import("../lineage-resolution.js").ResolutionAction;
	requestId: string;
	constructor(json: { instanceId: number; platformIndex: number; platformUid: string; action: import("../lineage-resolution.js").ResolutionAction; requestId: string }) {
		this.instanceId = json.instanceId; this.platformIndex = json.platformIndex; this.platformUid = json.platformUid;
		this.action = json.action; this.requestId = json.requestId;
	}
	static fromJSON(json: { instanceId: number; platformIndex: number; platformUid: string; action: import("../lineage-resolution.js").ResolutionAction; requestId: string }) {
		return new ResolvePlatformLineageRequest(json);
	}
	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, error: { type: "string" }, refused: { type: "boolean" }, requestId: { type: "string" },
			status: { type: "string" }, step: { type: "string" }, snapshotExportId: { type: ["string", "null"] }, passengers: { type: ["integer", "null"] } },
		required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) {
			return json as SimpleResponse & { refused?: boolean; requestId?: string; status?: string; step?: string; snapshotExportId?: string | null; passengers?: number | null };
		},
	};
}

export class LineageCandidatesRequest {
	declare ["constructor"]: typeof LineageCandidatesRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object", properties: { protectedSourceIndexes: { type: "array", items: { type: "integer" } } },
		required: ["protectedSourceIndexes"], additionalProperties: false,
	};
	protectedSourceIndexes: number[];
	constructor(json: { protectedSourceIndexes: number[] }) { this.protectedSourceIndexes = json.protectedSourceIndexes; }
	static fromJSON(json: { protectedSourceIndexes: number[] }) { return new LineageCandidatesRequest(json); }
	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, epoch: { type: "string" }, error: { type: "string" },
			platforms: { type: "array", items: { type: "object" } } }, required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) {
			return json as { success: boolean; epoch?: string; error?: string; platforms?: import("../lineage.js").ResolutionCandidate[] };
		},
	};
}


type ApplyStep = "prepare_delete" | "retarget" | "authorize" | "mint" | "release" | "restore";
type ApplyJson = { requestId: string; step: ApplyStep; platformIndex: number; platformUid: string; token: string;
	lineage?: string | null; generation?: number | null; exportId?: string | null; refreshIdentity?: boolean };

export class AbandonPlatformResolutionRequest {
	declare ["constructor"]: typeof AbandonPlatformResolutionRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.RECOVERY_RESOLVE;
	static jsonSchema: JsonSchema = {
		type: "object", properties: { requestId: { type: "string", pattern: REQUEST_ID_PATTERN } }, required: ["requestId"], additionalProperties: false,
	};
	requestId: string;
	constructor(json: { requestId: string }) { this.requestId = json.requestId; }
	static fromJSON(json: { requestId: string }) { return new AbandonPlatformResolutionRequest(json); }
	static Response = ResolvePlatformLineageRequest.Response;
}

export class ApplyLineageResolutionRequest {
	declare ["constructor"]: typeof ApplyLineageResolutionRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			requestId: { type: "string", pattern: REQUEST_ID_PATTERN },
			step: { enum: ["prepare_delete", "retarget", "authorize", "mint", "release", "restore"] },
			platformIndex: { type: "integer", minimum: 1 }, platformUid: { type: "string", minLength: 1 },
			token: { type: "string", minLength: 32, maxLength: 128 },
			lineage: { anyOf: [LINEAGE_SCHEMA, { type: "null" }] }, generation: { type: ["integer", "null"], minimum: 0 },
			exportId: { type: ["string", "null"] }, refreshIdentity: { type: "boolean" },
		},
		required: ["requestId", "step", "platformIndex", "platformUid", "token", "lineage", "generation", "exportId", "refreshIdentity"],
		additionalProperties: false,
	} as JsonSchema;
	requestId: string;
	step: ApplyStep;
	platformIndex: number;
	platformUid: string;
	token: string;
	lineage: string | null;
	generation: number | null;
	exportId: string | null;
	refreshIdentity: boolean;
	constructor(json: ApplyJson) {
		this.requestId = json.requestId; this.step = json.step; this.platformIndex = json.platformIndex; this.platformUid = json.platformUid;
		this.token = json.token; this.lineage = json.lineage ?? null; this.generation = json.generation ?? null;
		this.exportId = json.exportId ?? null; this.refreshIdentity = json.refreshIdentity === true;
	}
	static fromJSON(json: ApplyJson) {
		return new ApplyLineageResolutionRequest(json);
	}
	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, error: { type: "string" }, jobId: { type: "string" },
			lineage: { type: "string" }, generation: { type: "integer" }, platformUid: { type: "string" }, committed: { type: "boolean" } },
			required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) { return json as SimpleResponse & { jobId?: string; lineage?: string; generation?: number; platformUid?: string; committed?: boolean }; },
	};
}

