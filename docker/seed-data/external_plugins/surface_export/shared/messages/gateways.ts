import type { GatewayListingResponse, PassengerCarry, PlatformModel, ResolvedGateway } from "../dto.js";
import type { GatewayLinkPair } from "../gateway-links.js";
import { APPLIED_PLANETS_SCHEMA, PERMISSIONS, PLUGIN_NAME, SIMPLE_RESPONSE, type JsonSchema } from "./common.js";

export class InstanceListPlatformsRequest {
	declare ["constructor"]: typeof InstanceListPlatformsRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { forceName: { type: "string", default: "player" } },
		additionalProperties: false,
	};

	forceName: string;

	constructor(json: { forceName?: string } = {}) {
		this.forceName = json.forceName || "player";
	}

	static fromJSON(json: { forceName?: string }) { return new InstanceListPlatformsRequest(json); }

	static Response = {
		jsonSchema: { type: "object", properties: { instanceId: { type: "integer" }, instanceName: { type: "string" }, forceName: { type: "string" }, platforms: { type: "array" }, platformError: { type: ["string", "null"] }, debugMode: { type: ["boolean", "null"] }, autoPause: { type: ["boolean", "null"] }, tickPaused: { type: ["boolean", "null"] } }, required: ["instanceId", "instanceName", "forceName", "platforms"] } as JsonSchema,
		fromJSON(json: unknown) { return json as { instanceId: number; instanceName: string; forceName: string; platforms: PlatformModel[]; platformError?: string | null; debugMode?: boolean | null; autoPause?: boolean | null; tickPaused?: boolean | null; recovery?: import("../recovery.js").InstanceRecoveryStatus }; },
	};
}

/** The places of a server and what its force has unlocked. */
type SettingsQuery = { instanceId: number; scope: import("../running-settings.js").SettingsScope };
const settingsQuerySchema: JsonSchema = {
	type: "object", properties: { instanceId: { type: "integer" }, scope: { type: "string", enum: ["instance", "passengers"] } },
	required: ["instanceId", "scope"], additionalProperties: false,
};
const settingsResponse = {
	jsonSchema: { type: "object", properties: {
		instanceId: { type: "integer" }, epoch: { type: "string", minLength: 1 },
		values: { type: "object", additionalProperties: { type: ["boolean", "number", "string"] } },
	}, required: ["instanceId", "epoch", "values"], additionalProperties: false } as JsonSchema,
	fromJSON(json: unknown) { return json as import("../running-settings.js").RunningSettings; },
};

export class GetRunningSettingsRequest {
	declare ["constructor"]: typeof GetRunningSettingsRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static jsonSchema = settingsQuerySchema;
	static Response = settingsResponse;
	static permission(user: import("@clusterio/lib").IUser, message: { data?: unknown }) {
		user.checkPermission(PERMISSIONS.UI_VIEW);
		user.checkPermission((message.data as SettingsQuery | undefined)?.scope === "passengers"
			? "core.controller.get_config" : "core.instance.get_config");
	}
	constructor(public instanceId: number, public scope: SettingsQuery["scope"]) {}
	static fromJSON(json: SettingsQuery) { return new GetRunningSettingsRequest(json.instanceId, json.scope); }
}

export class ReadRunningSettingsRequest {
	declare ["constructor"]: typeof ReadRunningSettingsRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema = settingsQuerySchema;
	static Response = settingsResponse;
	constructor(public instanceId: number, public scope: SettingsQuery["scope"]) {}
	static fromJSON(json: SettingsQuery) { return new ReadRunningSettingsRequest(json.instanceId, json.scope); }
}

export class SpaceLocationsRequest {
	declare ["constructor"]: typeof SpaceLocationsRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = { type: "object", properties: {}, additionalProperties: false };
	static fromJSON() { return new SpaceLocationsRequest(); }

	static Response = {
		jsonSchema: { type: "object", properties: { locations: { type: "array", items: { type: "object", properties: {
			name: { type: "string" }, unlocked: { type: "boolean" }, planet: { type: "boolean" } }, required: ["name", "unlocked", "planet"] } } },
			required: ["locations"] } as JsonSchema,
		fromJSON(json: unknown) { return json as { locations: Array<{ name: string; unlocked: boolean; planet: boolean }> }; },
	};
}

const RESOLVED_TARGET_SCHEMA: JsonSchema = {
	type: "object",
	properties: {
		instanceId: { type: "integer" },
		instanceName: { type: "string" },
		targetGateway: { type: "string" },
		online: { type: "boolean" },
		address: { type: "string" },
		planets: { type: "array", items: { type: "string" } },
	},
	required: ["instanceId", "instanceName", "targetGateway", "online"],
	additionalProperties: false,
};
const RESOLVED_GATEWAYS_SCHEMA: JsonSchema = {
	type: "array",
	items: {
		type: "object",
		properties: {
			gatewayName: { type: "string" },
			targets: { type: "array", items: RESOLVED_TARGET_SCHEMA },
			unlinkedPlanets: { type: "array", items: { type: "string" } },
		},
		required: ["gatewayName", "targets"],
		additionalProperties: false,
	},
};
const PASSENGER_CARRY_SCHEMA: JsonSchema = {
	type: "object",
	properties: { armor: { type: "boolean" }, inventory: { type: "boolean" } },
	required: ["armor", "inventory"],
	additionalProperties: false,
};

const GATEWAY_LINK_PAIR_SCHEMA: JsonSchema = { type: "array", items: { type: "integer" }, minItems: 2, maxItems: 2 };

export class GetGatewaysRequest {
	declare ["constructor"]: typeof GetGatewaysRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.UI_VIEW;
	static jsonSchema: JsonSchema = { type: "object", properties: {}, additionalProperties: false };

	constructor(_json: Record<string, unknown> = {}) {}

	static fromJSON(_json: unknown) { return new GetGatewaysRequest(); }

	static Response = {
		jsonSchema: {
			type: "object",
			properties: {
				links: { type: "array", items: GATEWAY_LINK_PAIR_SCHEMA },
				linkError: { type: "string" },
			},
			required: ["links"],
		} as JsonSchema,
		fromJSON(json: unknown) {
			return json as GatewayListingResponse;
		},
	};
}

export class SetGatewayLinkRequest {
	declare ["constructor"]: typeof SetGatewayLinkRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.TRANSFER_EXPORTS;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			link: { type: "array", items: GATEWAY_LINK_PAIR_SCHEMA },
			unlink: { type: "array", items: GATEWAY_LINK_PAIR_SCHEMA },
		},
		required: ["link", "unlink"],
		additionalProperties: false,
	};

	link: GatewayLinkPair[];
	unlink: GatewayLinkPair[];

	constructor(json: { link: GatewayLinkPair[]; unlink: GatewayLinkPair[] }) {
		this.link = json.link;
		this.unlink = json.unlink;
	}

	static fromJSON(json: { link: GatewayLinkPair[]; unlink: GatewayLinkPair[] }) { return new SetGatewayLinkRequest(json); }

	static Response = SIMPLE_RESPONSE;
}

export interface GatewayConfigPayload {
	gateways: ResolvedGateway[];
	activeGatewayNames?: string[];
	passengerCarry?: PassengerCarry;
}

export class GetGatewayConfigRequest {
	declare ["constructor"]: typeof GetGatewayConfigRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { instanceId: { type: "integer" }, planets: APPLIED_PLANETS_SCHEMA },
		required: ["instanceId"],
		additionalProperties: false,
	};

	instanceId: number;
	planets?: string[];

	constructor(json: { instanceId: number; planets?: string[] }) {
		this.instanceId = json.instanceId;
		if (json.planets !== undefined) this.planets = json.planets;
	}

	static fromJSON(json: { instanceId: number; planets?: string[] }) { return new GetGatewayConfigRequest(json); }

	static Response = {
		jsonSchema: { type: "object", properties: { gateways: RESOLVED_GATEWAYS_SCHEMA, activeGatewayNames: { type: "array", items: { type: "string" } }, passengerCarry: PASSENGER_CARRY_SCHEMA }, required: ["gateways"] } as JsonSchema,
		fromJSON(json: unknown) {
			return json as GatewayConfigPayload;
		},
	};
}

export interface RosterInstance {
	instanceId: number;
	name: string;
	address: string;
	online: boolean;
	self: boolean;
}

const ROSTER_INSTANCES_SCHEMA: JsonSchema = {
	type: "array",
	items: {
		type: "object",
		properties: {
			instanceId: { type: "integer" },
			name: { type: "string" },
			address: { type: "string" },
			online: { type: "boolean" },
			self: { type: "boolean" },
		},
		required: ["instanceId", "name", "address", "online", "self"],
		additionalProperties: false,
	},
};

export class GetInstanceRosterRequest {
	declare ["constructor"]: typeof GetInstanceRosterRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { instanceId: { type: "integer" } },
		required: ["instanceId"],
		additionalProperties: false,
	};

	instanceId: number;

	constructor(json: { instanceId: number }) {
		this.instanceId = json.instanceId;
	}

	static fromJSON(json: { instanceId: number }) { return new GetInstanceRosterRequest(json); }

	static Response = {
		jsonSchema: {
			type: "object",
			properties: { instances: ROSTER_INSTANCES_SCHEMA },
			required: ["instances"],
		} as JsonSchema,
		fromJSON(json: unknown) {
			return json as { instances: RosterInstance[] };
		},
	};
}

export class AnnouncePlayerTravelRequest {
	declare ["constructor"]: typeof AnnouncePlayerTravelRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { playerName: { type: "string" }, sourceName: { type: "string" }, targetName: { type: "string" } },
		required: ["playerName", "sourceName", "targetName"], additionalProperties: false,
	};
	constructor(public playerName: string, public sourceName: string, public targetName: string) {}
	static fromJSON(json: { playerName: string; sourceName: string; targetName: string }) {
		return new this(json.playerName, json.sourceName, json.targetName);
	}
	static Response = SIMPLE_RESPONSE;
}

export interface RouteAlert {
	key: string;
	platformName: string;
	forceName: string;
	icon: string;
	active: boolean;
	reason?: unknown;
}

const ROUTE_ALERT_SCHEMA: JsonSchema = {
	type: "object",
	properties: {
		key: { type: "string" }, platformName: { type: "string" }, forceName: { type: "string" },
		icon: { type: "string" }, active: { type: "boolean" }, reason: {},
	},
	required: ["key", "platformName", "forceName", "icon", "active"],
	additionalProperties: false,
};

export class RouteAlertEvent {
	declare ["constructor"]: typeof RouteAlertEvent;
	static plugin = PLUGIN_NAME;
	static type = "event" as const;
	static src = "instance" as const;
	static dst = "controller" as const;
	static jsonSchema: JsonSchema = { type: "object", properties: { alert: ROUTE_ALERT_SCHEMA }, required: ["alert"], additionalProperties: false };
	constructor(public alert: RouteAlert) {}
	static fromJSON(json: { alert: RouteAlert }) { return new this(json.alert); }
}

export class RelayRouteAlertRequest {
	declare ["constructor"]: typeof RelayRouteAlertRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: { alert: ROUTE_ALERT_SCHEMA, sourceInstanceId: { type: "integer" }, sourceName: { type: "string" } },
		required: ["alert", "sourceInstanceId", "sourceName"],
		additionalProperties: false,
	};
	constructor(public alert: RouteAlert, public sourceInstanceId: number, public sourceName: string) {}
	static fromJSON(json: { alert: RouteAlert; sourceInstanceId: number; sourceName: string }) {
		return new this(json.alert, json.sourceInstanceId, json.sourceName);
	}
	static Response = SIMPLE_RESPONSE;
}

export class PushGatewayConfigRequest {
	declare ["constructor"]: typeof PushGatewayConfigRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "controller" as const;
	static dst = "instance" as const;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			gateways: RESOLVED_GATEWAYS_SCHEMA,
			activeGatewayNames: { type: "array", items: { type: "string" } },
			passengerCarry: PASSENGER_CARRY_SCHEMA,
			// Accept and ignore this retired field during a rolling controller upgrade.
			discordInvite: { type: "string" },
		},
		required: ["gateways"],
		additionalProperties: false,
	};

	gateways: ResolvedGateway[];
	activeGatewayNames?: string[];
	passengerCarry?: PassengerCarry;

	constructor(json: GatewayConfigPayload) {
		this.gateways = json.gateways;
		this.activeGatewayNames = json.activeGatewayNames;
		this.passengerCarry = json.passengerCarry;
	}

	static fromJSON(json: GatewayConfigPayload) {
		return new PushGatewayConfigRequest(json);
	}

	static Response = SIMPLE_RESPONSE;
}

export interface LocationIconResponse {
	available: boolean;
	pngBase64?: string;
	width?: number;
	height?: number;
	packId?: number;
	identity?: string;
}

export class GetLocationIconRequest {
	declare ["constructor"]: typeof GetLocationIconRequest;
	static plugin = PLUGIN_NAME;
	static type = "request" as const;
	static src = "control" as const;
	static dst = "controller" as const;
	static permission = PERMISSIONS.UI_VIEW;
	static jsonSchema: JsonSchema = {
		type: "object",
		properties: {
			name: { type: "string", minLength: 1, maxLength: 200 },
			instanceId: { type: ["integer", "null"] },
			modPackId: { type: ["integer", "null"] },
		},
		required: ["name"],
		additionalProperties: false,
	};

	name: string;
	instanceId?: number | null;
	modPackId?: number | null;

	constructor(json: { name: string; instanceId?: number | null; modPackId?: number | null }) {
		this.name = json.name;
		if (json.instanceId !== undefined) this.instanceId = json.instanceId;
		if (json.modPackId !== undefined) this.modPackId = json.modPackId;
	}

	static fromJSON(json: { name: string; instanceId?: number | null; modPackId?: number | null }) {
		return new GetLocationIconRequest(json);
	}

	static Response = {
		jsonSchema: {
			type: "object",
			properties: {
				available: { type: "boolean" },
				pngBase64: { type: "string" },
				width: { type: "integer" },
				height: { type: "integer" },
				packId: { type: "integer" },
				identity: { type: "string" },
			},
			required: ["available"],
			additionalProperties: false,
		} as JsonSchema,
		fromJSON(json: unknown) {
			return json as LocationIconResponse;
		},
	};
}

