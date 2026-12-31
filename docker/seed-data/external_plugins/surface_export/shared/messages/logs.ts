import type { FileProblemModel, TransactionLogEntryModel, TransferSummaryModel } from "../dto.js";
import { PERMISSIONS, PLUGIN_NAME, type JsonSchema, type SimpleResponse } from "./common.js";

export class GetPlatformTreeRequest {
	declare ["constructor"]: typeof GetPlatformTreeRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.UI_VIEW;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { forceName: { type: "string", default: "player" } },
		additionalProperties: false,
	};

	forceName: string;

	constructor(json: { forceName?: string } = {}) {
		this.forceName = json.forceName || "player";
	}

	static fromJSON(json: { forceName?: string }) { return new GetPlatformTreeRequest(json); }

	static Response = {
		jsonSchema: {
			type: "object",
			properties: {
				revision: { type: "integer" },
				generatedAt: { type: "number" },
				forceName: { type: "string" },
				hosts: { type: "array", items: { type: "object" } },
				unassignedInstances: { type: "array", items: { type: "object" } },
				fileProblems: { type: "array", items: { type: "object" } },
			},
			required: ["revision", "generatedAt", "forceName", "hosts", "unassignedInstances", "fileProblems"],
		} as JsonSchema,
		fromJSON(json: unknown) {
			return json as { revision: number; generatedAt: number; forceName: string; hosts: unknown[]; unassignedInstances: unknown[];
				fileProblems: FileProblemModel[] };
		},
	};
}

export class ListTransactionLogsRequest {
	declare ["constructor"]: typeof ListTransactionLogsRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.VIEW_LOGS;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { limit: { type: "integer", minimum: 1, maximum: 500, default: 50 } },
		additionalProperties: false,
	};

	limit: number;

	constructor(json: { limit?: number } = {}) {
		this.limit = json.limit || 50;
	}

	static fromJSON(json: { limit?: number }) { return new ListTransactionLogsRequest(json); }

	static Response = {
		jsonSchema: { type: "array", items: { type: "object" } } as JsonSchema,
		fromJSON(json: unknown) { return json as TransferSummaryModel[]; },
	};
}

export class SetSurfaceExportSubscriptionRequest {
	declare ["constructor"]: typeof SetSurfaceExportSubscriptionRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.UI_VIEW;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			tree: { type: "boolean", default: false },
			transfers: { type: "boolean", default: false },
			logs: { type: "boolean", default: false },
			transferId: { type: ["string", "null"], default: null },
		},
		additionalProperties: false,
	};

	tree: boolean;
	transfers: boolean;
	logs: boolean;
	transferId: string | null;

	constructor(json: { tree?: boolean; transfers?: boolean; logs?: boolean; transferId?: string | null } = {}) {
		this.tree = json.tree || false;
		this.transfers = json.transfers || false;
		this.logs = json.logs || false;
		this.transferId = json.transferId || null;
	}

	static fromJSON(json: { tree?: boolean; transfers?: boolean; logs?: boolean; transferId?: string | null }) {
		return new SetSurfaceExportSubscriptionRequest(json);
	}
}

export class SurfaceExportTreeUpdateEvent {
	declare ["constructor"]: typeof SurfaceExportTreeUpdateEvent;
	static plugin = PLUGIN_NAME;
	static type = "event" as const;
	static src = "controller" as const;
	static dst = "control" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			revision: { type: "integer" },
			generatedAt: { type: "number" },
			forceName: { type: "string" },
			tree: { type: "object" },
		},
		required: ["revision", "generatedAt", "forceName", "tree"],
		additionalProperties: false,
	};

	revision: number;
	generatedAt: number;
	forceName: string;
	tree: Record<string, unknown>;

	constructor(json: { revision: number; generatedAt: number; forceName: string; tree: Record<string, unknown> }) {
		this.revision = json.revision;
		this.generatedAt = json.generatedAt;
		this.forceName = json.forceName;
		this.tree = json.tree;
	}

	static fromJSON(json: { revision: number; generatedAt: number; forceName: string; tree: Record<string, unknown> }) {
		return new SurfaceExportTreeUpdateEvent(json);
	}
}

export class SurfaceExportTransferUpdateEvent {
	declare ["constructor"]: typeof SurfaceExportTransferUpdateEvent;
	static plugin = PLUGIN_NAME;
	static type = "event" as const;
	static src = "controller" as const;
	static dst = "control" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			revision: { type: "integer" },
			generatedAt: { type: "number" },
			transfer: { type: "object" },
		},
		required: ["revision", "generatedAt", "transfer"],
		additionalProperties: false,
	};

	revision: number;
	generatedAt: number;
	transfer: TransferSummaryModel;

	constructor(json: { revision: number; generatedAt: number; transfer: TransferSummaryModel }) {
		this.revision = json.revision;
		this.generatedAt = json.generatedAt;
		this.transfer = json.transfer;
	}

	static fromJSON(json: { revision: number; generatedAt: number; transfer: TransferSummaryModel }) {
		return new SurfaceExportTransferUpdateEvent(json);
	}
}

export class SurfaceExportLogUpdateEvent {
	declare ["constructor"]: typeof SurfaceExportLogUpdateEvent;
	static plugin = PLUGIN_NAME;
	static type = "event" as const;
	static src = "controller" as const;
	static dst = "control" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			revision: { type: "integer" },
			generatedAt: { type: "number" },
			transferId: { type: "string" },
			event: { type: "object" },
			transferInfo: { type: ["object", "null"] },
			summary: { type: ["object", "null"] },
		},
		required: ["revision", "generatedAt", "transferId", "event", "transferInfo", "summary"],
		additionalProperties: false,
	};

	revision: number;
	generatedAt: number;
	transferId: string;
	event: TransactionLogEntryModel;
	transferInfo: Record<string, unknown> | null;
	summary: Record<string, unknown> | null;

	constructor(json: { revision: number; generatedAt: number; transferId: string; event: TransactionLogEntryModel; transferInfo: Record<string, unknown> | null; summary: Record<string, unknown> | null }) {
		this.revision = json.revision;
		this.generatedAt = json.generatedAt;
		this.transferId = json.transferId;
		this.event = json.event;
		this.transferInfo = json.transferInfo;
		this.summary = json.summary;
	}

	static fromJSON(json: { revision: number; generatedAt: number; transferId: string; event: TransactionLogEntryModel; transferInfo: Record<string, unknown> | null; summary: Record<string, unknown> | null }) {
		return new SurfaceExportLogUpdateEvent(json);
	}
}


export class GetTransactionLogRequest {
	declare ["constructor"]: typeof GetTransactionLogRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = ["controller", "instance", "control"] as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.VIEW_LOGS;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { transferId: { type: "string" } },
		required: ["transferId"],
		additionalProperties: false,
	};

	transferId: string;

	constructor(json: { transferId: string }) {
		this.transferId = json.transferId;
	}

	static fromJSON(json: { transferId: string }) { return new GetTransactionLogRequest(json); }

	static Response = {
		jsonSchema: { type: "object", properties: { success: { type: "boolean" }, transferId: { type: "string" }, events: { type: "array" }, detailRetained: { type: "boolean" }, detailUnreadable: { type: "string" }, transferInfo: { type: ["object", "null"] }, summary: { type: ["object", "null"] }, error: { type: "string" } }, required: ["success"] } as JsonSchema,
		fromJSON(json: unknown) {
			return json as SimpleResponse & {
				transferId?: string;
				events?: TransactionLogEntryModel[];
				detailRetained?: boolean;
				detailUnreadable?: string;
				transferInfo?: Record<string, unknown> | null;
				summary?: Record<string, unknown> | null;
			};
		},
	};
}

