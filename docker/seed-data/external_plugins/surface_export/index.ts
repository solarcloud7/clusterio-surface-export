import type * as lib from "@clusterio/lib";

import * as messages from "./messages.js";
const { PERMISSIONS } = messages;

const PLUGIN_NAME = "surface_export";

declare module "@clusterio/lib" {
	export interface ControllerConfigFields {
		"surface_export.max_inflight_transfers_per_instance": number;
		"surface_export.passenger_carry_armor": boolean;
		"surface_export.passenger_carry_inventory": boolean;
		"surface_export.max_storage_size": number;
		"surface_export.platform_source_of_truth": string;
		"surface_export.transaction_log_detail_entries": number;
		"surface_export.transfer_validation_timeout_seconds": number;
	}

	export interface Permissions {
		"surface_export.exports.list": never;
		"surface_export.exports.transfer": never;
		"surface_export.ui.view": never;
		"surface_export.logs.view": never;
		"surface_export.recovery.resolve": never;
	}
}

export const plugin = {
	name: PLUGIN_NAME,
	title: "Surface Export",
	description: "Export and import Factorio space platforms between Clusterio instances",
	instanceEntrypoint: "dist/node/instance.js",
	controllerEntrypoint: "dist/node/controller.js",
	migrationEntrypoint: "dist/node/lib/common/migration.js",
	webEntrypoint: "./web",
	routes: ["/surface-export"],
	features: ["SavePatching", "ScriptCommands"],
	permissions: [
		{
			name: PERMISSIONS.LIST_EXPORTS,
			title: "List Surface Exports",
			description: "Allows listing stored Surface Export platform snapshots on the controller.",
		},
		{
			name: PERMISSIONS.TRANSFER_EXPORTS,
			title: "Transfer Surface Exports",
			description: "Allows pushing a stored Surface Export snapshot onto a target instance.",
		},
		{
			name: PERMISSIONS.UI_VIEW,
			title: "View Surface Export UI",
			description: "Allows viewing Surface Export web UI pages and platform tree data.",
		},
		{
			name: PERMISSIONS.RECOVERY_RESOLVE,
			title: "Resolve Surface Export platform conflicts",
			description: "Allows keeping, adopting, releasing or deleting copies of a platform that startup recovery quarantined, and closing an import whose result no longer exists.",
		},
		{
			name: PERMISSIONS.VIEW_LOGS,
			title: "View Surface Export Transaction Logs",
			description: "Allows viewing transaction log summaries and details for Surface Export transfers.",
		},
	],
	instanceConfigFields: {
		[`${PLUGIN_NAME}.planets`]: {
			title: "Planets on this server",
			description: "Comma-separated installed planet names, such as gleba,aquilo. The first is the home planet for player arrivals and platform imports without a destination; it must have a safe arrival position near 0,0. Every other planet is unavailable, including planets from mods added later. Empty makes every planet available with Nauvis the home planet. Applies on instance restart. Existing surfaces and schedules remain; ships already arriving can unload and leave.",
			type: "string", initialValue: "",
		},
		[`${PLUGIN_NAME}.batch_size`]: {
			title: "Entities per batch",
			description: "Maximum entities processed per job batch. This does not limit time spent in other stages.",
			type: "number",
			initialValue: 50,
			optional: true,
		},
		[`${PLUGIN_NAME}.belt_batch_size`]: {
			title: "Belt items restored per batch",
			description: "Target stacks or belt lines restored per batch. Each captured lane group is restored and checked together, so a large group may exceed this target.",
			type: "number", initialValue: 500,
		},
		[`${PLUGIN_NAME}.belt_capture_budget`]: {
			title: "Belts captured per step",
			description: "Belts whose cargo a transfer reads and clears per callback on the source. The remaining drifted items are swept in one callback afterwards. Clones and file exports capture every belt in one callback regardless.",
			type: "number", initialValue: 100,
		},
		[`${PLUGIN_NAME}.belt_trace`]: {
			title: "Diagnostics: record belt item positions",
			description: "For investigating items that arrive in the wrong place on a belt. Also records where every belt item sits after a "
				+ "restore that succeeded. A restore that fails keeps this evidence whether this is on or off. Leave off otherwise.",
			type: "boolean", initialValue: false,
		},
		[`${PLUGIN_NAME}.show_progress`]: {
			title: "Show progress in game",
			description: "Show in-game progress notifications for batched imports and exports.",
			type: "boolean",
			initialValue: true,
			optional: true,
		},
		[`${PLUGIN_NAME}.profile_batches`]: {
			title: "Diagnostics: time each batch",
			description: "For investigating a slow transfer. Saves how long each batch took, for up to 2,000 batches per job. "
				+ "Stage totals are recorded whether this is on or off. Leave off otherwise.",
			type: "boolean", initialValue: false,
		},
		[`${PLUGIN_NAME}.debug_mode`]: {
			title: "Debug mode",
			description: "Saves comparison files for each transfer, and gives administrators development tools that can copy items. "
				+ "Leave off otherwise.",
			type: "boolean",
			initialValue: false,
			optional: true,
		},
		[`${PLUGIN_NAME}.debug_destination_snapshot`]: {
			title: "Diagnostics: full destination snapshot",
			description: "For comparing a platform with what arrived. Saves a full snapshot of the platform on the destination after validation succeeds. "
				+ "Requires debug mode and adds a scan that can pause the game. Transfer logs and failure diagnostics remain available when this is off.",
			type: "boolean", initialValue: false,
		},
	},
	controllerConfigFields: {
		[`${PLUGIN_NAME}.max_inflight_transfers_per_instance`]: {
			title: "Max in-flight transfers per instance",
			description: "Incoming and outgoing transfers count together. 1 runs them in sequence. 2 allows overlap. "
				+ "The next queue check uses the limit. Active transfers finish.",
			type: "number",
			// Clusterio 2.1.2 checks enum membership before converting CLI strings to numbers.
			enum: [1, 2, "1", "2"],
			initialValue: 1,
		},
		[`${PLUGIN_NAME}.passenger_carry_armor`]: {
			title: "Transfer player armor",
			description: "Players aboard a platform that transfers through a gateway take their equipped armor with them. "
				+ "Applies to the next transfer.",
			type: "boolean",
			initialValue: true,
		},
		[`${PLUGIN_NAME}.passenger_carry_inventory`]: {
			title: "Transfer player inventory",
			description: "Players aboard a platform that transfers through a gateway take their main inventory, weapons, ammunition "
				+ "and logistic trash with them. Applies to the next transfer.",
			type: "boolean",
			initialValue: false,
		},
		[`${PLUGIN_NAME}.max_storage_size`]: {
			title: "Stored Payload Downloads",
			description: "Number of platform payload files retained for download. The oldest file is removed when the limit is reached. "
				+ "Removing a file does not remove its transfer log.",
			type: "number",
			initialValue: 20,
		},
		[`${PLUGIN_NAME}.platform_source_of_truth`]: {
			title: "Platform source of truth",
			description: "plugin_history protects restored source copies that already transferred away. save_game accepts a restored copy with a warning only when the server recorded as holding its current copy confirms that copy is gone; duplicates and unverified copies stay quarantined in both modes. Applies when each instance restarts; active transfers remain protected.",
			type: "string",
			enum: ["plugin_history", "save_game"],
			initialValue: "plugin_history",
		},
		[`${PLUGIN_NAME}.transaction_log_detail_entries`]: {
			title: "Saved Detailed Transfer Logs",
			description: "Number of transfers retaining step timings and audit evidence. Failed transfers take priority, followed by recent successes; "
				+ "availability of the payload download also affects retention. Other transfers keep their summary and outcome. Range: 10–5,000.",
			type: "number",
			initialValue: 100,
		},
		[`${PLUGIN_NAME}.transfer_validation_timeout_seconds`]: {
			title: "Check delayed job status after (seconds)",
			description: "After this wait, verify the Lua job state and progress. Queue waits and unavailable status do not cancel work or release platforms. "
				+ "Range: 5–120 seconds. Applies to the next transfer without a restart.",
			type: "number",
			initialValue: 30,
			optional: true,
		},
	},
	messages: [
		messages.OperationTimingEvent,
		messages.GetRunningSettingsRequest,
		messages.ReadRunningSettingsRequest,
		messages.ExportPlatformRequest,
		messages.PlatformExportEvent,
		messages.ImportPlatformRequest,
		messages.JobsStatusRequest,
		messages.ReadExportRequest,
		messages.ListExportsRequest,
		messages.GetStoredExportRequest,
		messages.ImportUploadedExportRequest,
		messages.ImportBlueprintRequest,
		messages.ImportBlueprintPlatformRequest,
		messages.ExportPlatformForDownloadRequest,
		messages.TransferPlatformRequest,
		messages.StartPlatformTransferRequest,
		messages.InstanceListPlatformsRequest,
		messages.SpaceLocationsRequest,
		messages.TransferValidationEvent,
		messages.ImportOperationCompleteEvent,
		messages.DeleteSourcePlatformRequest,
		messages.DestinationTransferGateRequest,
		messages.ArrivalWarningsRequest,
		messages.UnlockSourcePlatformRequest,
		messages.GetSourceTransferLockStateRequest,
		messages.TransferStatusUpdate,
		messages.GetPlatformTreeRequest,
		messages.ListTransactionLogsRequest,
		messages.GetTransactionLogRequest,
		messages.ReadEntityEvidenceRequest,
		messages.SetSurfaceExportSubscriptionRequest,
		messages.SurfaceExportTreeUpdateEvent,
		messages.SurfaceExportTransferUpdateEvent,
		messages.SurfaceExportLogUpdateEvent,
		messages.PlatformStateChangedEvent,
		messages.GetGatewaysRequest,
		messages.GetLocationIconRequest,
		messages.SetGatewayLinkRequest,
		messages.GetGatewayConfigRequest,
		messages.RecoveryPolicyRequest,
		messages.LineageClassifyRequest,
		messages.LineagePresenceRequest,
		messages.ListLineageConflictsRequest,
		messages.ResolvePlatformLineageRequest,
		messages.AbandonPlatformResolutionRequest,
		messages.CloseUnknownUploadRequest,
		messages.LineageCandidatesRequest,
		messages.ApplyLineageResolutionRequest,
		messages.GetInstanceRosterRequest,
		messages.AnnouncePlayerTravelRequest,
		messages.RouteAlertEvent,
		messages.RelayRouteAlertRequest,
		messages.PushGatewayConfigRequest,
	],
	ctlEntrypoint: "dist/node/control.js",
} satisfies lib.PluginDeclaration;
