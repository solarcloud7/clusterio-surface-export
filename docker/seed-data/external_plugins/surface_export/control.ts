import fs from "fs";
import type { CtlPluginContext } from "@clusterio/ctl";
import { Command, CommandTree } from "@clusterio/lib";
import * as messages from "./messages.js";
import { getErrorMessage } from "./helpers.js";
import { readPlatformBlueprint } from "./shared/blueprint-import.js";

type ControlLike = {
	sendTo: <T = unknown>(target: string, message: unknown) => Promise<T>;
	output: { human: boolean; result: (data: unknown, human?: () => void) => void };
};

type YargsLike = { positional: (name: string, opts: unknown) => void; option: (name: string, opts: unknown) => void };

const surfaceExportCommands = new CommandTree({
	name: "surface-export",
	description: "Surface Export plugin commands",
});

surfaceExportCommands.add(new Command({
	definition: ["restore-snapshot <exportId> <targetInstanceId> <requestId> [platformName]",
		"Explicitly create a new copy from a retained snapshot; reuse requestId when retrying the same request",
		(yargs: YargsLike) => {
			yargs.positional("exportId", { type: "string", describe: "Stored snapshot identifier" });
			yargs.positional("targetInstanceId", { type: "number", describe: "Destination instance" });
			yargs.positional("requestId", { type: "string", describe: "UUID for this restoration request" });
			yargs.positional("platformName", { type: "string", describe: "Optional new platform name" });
		}],
	handler: async (args: { exportId: string; targetInstanceId: number; requestId: string; platformName?: string }, control: ControlLike) => {
		const response = await control.sendTo("controller", new messages.ImportUploadedExportRequest({
			targetInstanceId: args.targetInstanceId, exportData: {}, restoreExportId: args.exportId,
			restoreRequestId: args.requestId, platformName: args.platformName,
		})) as messages.SimpleResponse;
		if (!response.success) throw new Error(response.error || "The snapshot was not restored, and the controller gave no reason");
		control.output.result(response, () => console.log(JSON.stringify(response)));
	},
}));

surfaceExportCommands.add(new Command({
	definition: ["conflicts [instanceId]", "List quarantined platform copies, their live verdict and the actions each allows (JSON; hints are not authority)",
		(yargs: YargsLike) => {
			yargs.positional("instanceId", { type: "number", describe: "Only this instance" });
		}],
	handler: async (args: { instanceId?: number }, control: ControlLike) => {
		const response = await control.sendTo("controller", new messages.ListLineageConflictsRequest({ instanceId: args.instanceId ?? null }));
		control.output.result(response, () => console.log(JSON.stringify(response, null, 2)));
	},
}));

surfaceExportCommands.add(new Command({
	definition: ["resolve-platform <instanceId> <platformIndex> <platformUid> <action> <requestId>",
		"Resolve one quarantined copy; reuse requestId when retrying the same request after a lost reply",
		(yargs: YargsLike) => {
			yargs.positional("instanceId", { type: "number", describe: "Instance holding the quarantined copy" });
			yargs.positional("platformIndex", { type: "number", describe: "Platform index shown by conflicts" });
			yargs.positional("platformUid", { type: "string", describe: "Platform identity shown by conflicts" });
			yargs.positional("action", { type: "string", choices: ["keep_this", "keep_other", "adopt", "stale_copy", "new_platform", "release"],
				describe: "Action offered by conflicts for this copy" });
			yargs.positional("requestId", { type: "string", describe: "Unique ID for this resolution request" });
		}],
	handler: async (args: { instanceId: number; platformIndex: number; platformUid: string; action: string; requestId: string }, control: ControlLike) => {
		const response = await control.sendTo("controller", new messages.ResolvePlatformLineageRequest({
			instanceId: args.instanceId, platformIndex: args.platformIndex, platformUid: args.platformUid,
			action: args.action as messages.ResolvePlatformLineageRequest["action"], requestId: args.requestId,
		})) as messages.SimpleResponse;
		if (!response.success) throw new Error(response.error || "The resolution did not finish, and the controller gave no reason");
		control.output.result(response, () => console.log(JSON.stringify(response)));
	},
}));

surfaceExportCommands.add(new Command({
	definition: ["abandon-resolution <requestId>",
		"Abandon an in-progress resolution that has not deleted or committed a copy; the copy's protection is restored",
		(yargs: YargsLike) => {
			yargs.positional("requestId", { type: "string", describe: "Request ID of the in-progress resolution" });
		}],
	handler: async (args: { requestId: string }, control: ControlLike) => {
		const response = await control.sendTo("controller", new messages.AbandonPlatformResolutionRequest({ requestId: args.requestId })) as
			ReturnType<typeof messages.AbandonPlatformResolutionRequest.Response.fromJSON>;
		if (response.status !== "failed" && response.status !== "completed") throw new Error(response.error || "The resolution was not abandoned");
		control.output.result(response, () => console.log(JSON.stringify(response)));
	},
}));

// A second name is the one from before 0.13.0-beta.9. Scripts may still use it.
surfaceExportCommands.add(new Command({
	definition: [["close-import <operationId>", "close-upload"],
		"Close an import that waits for a result nobody has any more; look on its server first whether the ship arrived",
		(yargs: YargsLike) => {
			yargs.positional("operationId", { type: "string", describe: "Operation ID of the import, shown by list-transfers" });
		}],
	handler: async (args: { operationId: string }, control: ControlLike) => {
		const response = await control.sendTo("controller", new messages.CloseUnknownUploadRequest({ operationId: args.operationId })) as messages.SimpleResponse;
		if (!response.success) throw new Error(response.error || "The import was not closed, and the controller gave no reason");
		control.output.result(response, () => console.log(JSON.stringify(response)));
	},
}));

surfaceExportCommands.add(new Command({
	definition: ["list", "List stored platform exports"],
	handler: async function(_args: Record<string, unknown>, control: ControlLike) {
		const entries = await control.sendTo("controller", new messages.ListExportsRequest()) as messages.StoredExportSummaryModel[];
		entries.sort((a, b) => b.timestamp - a.timestamp);
		control.output.result(entries, () => {
			if (!entries.length) {
				console.log("No stored platform exports available");
				return;
			}
			const lines = entries
				.map(entry => `${entry.exportId}\t${entry.platformName}\tinstance ${entry.instanceId}\t${new Date(entry.timestamp).toISOString()}\t${entry.size} bytes`);
			console.log(["Export ID\tPlatform\tSource\tTimestamp\tSize"].concat(lines).join("\n"));
		});
	},
}));

surfaceExportCommands.add(new Command({
	definition: [
		"list-transfers [limit]",
		"List recent transfer records as JSON (machine-readable; best-effort registry view)",
		(yargs: YargsLike) => {
			yargs.positional("limit", { describe: "Maximum records to return (1-500)", type: "number", default: 50 });
		},
	],
	handler: async function(args: { limit?: number | string }, control: ControlLike) {
		const limit = Number(args.limit ?? 50);
		if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
			throw new Error(`limit must be an integer between 1 and 500 (got ${JSON.stringify(args.limit)})`);
		}
		const summaries = await control.sendTo("controller",
			new messages.ListTransactionLogsRequest({ limit })) as messages.TransferSummaryModel[];
		control.output.result(summaries, () => console.log(JSON.stringify(summaries)));
	},
}));

surfaceExportCommands.add(new Command({
	definition: [
		"get-export <exportId> [outputFile]",
		"Download a stored export payload as JSON",
		(yargs: YargsLike) => {
			yargs.positional("exportId", { describe: "Stored export identifier", type: "string" });
			yargs.positional("outputFile", { describe: "Output file path (default: stdout)", type: "string" });
		},
	],
	handler: async function(args: { exportId: string; outputFile?: string }, control: ControlLike) {
		const response = await control.sendTo("controller", new messages.GetStoredExportRequest({
			exportId: args.exportId,
		})) as ReturnType<typeof messages.GetStoredExportRequest.Response.fromJSON>;
		if (!response.success) {
			throw new Error(response.error || "Export not found");
		}
		const json = JSON.stringify(response.exportData, null, 2);
		if (args.outputFile) {
			fs.writeFileSync(args.outputFile, json, "utf8");
			control.output.result({ outputFile: args.outputFile, bytes: json.length },
				() => console.log(`Written ${json.length} bytes to ${args.outputFile}`));
			return;
		}
		control.output.result(response.exportData, () => console.log(json));
	},
}));

surfaceExportCommands.add(new Command({
	definition: [
		["import <file> <targetInstanceId> [forceName] [platformName]", "upload-import"],
		"Import a JSON export file onto a target instance",
		(yargs: YargsLike) => {
			yargs.positional("file", { describe: "Path to JSON export file", type: "string" });
			yargs.positional("targetInstanceId", { describe: "Target instance ID", type: "number" });
			yargs.positional("forceName", { describe: "Force name", type: "string", default: "player" });
			yargs.positional("platformName", { describe: "Optional platform name override", type: "string" });
		},
	],
	handler: async function(args: { file: string; targetInstanceId: number | string; forceName?: string; platformName?: string }, control: ControlLike) {
		const targetInstanceId = Number(args.targetInstanceId);
		if (Number.isNaN(targetInstanceId)) {
			throw new Error("targetInstanceId must be a number");
		}
		const raw = fs.readFileSync(args.file, "utf8");
		let exportData: Record<string, unknown>;
		try {
			exportData = JSON.parse(raw);
		} catch (err: unknown) {
			throw new Error(`Invalid JSON in ${args.file}: ${getErrorMessage(err)}`);
		}
		if (!exportData || typeof exportData !== "object" || Array.isArray(exportData)) {
			throw new Error("Export file must contain a JSON object");
		}
		if (control.output.human) console.log(`Sending ${(raw.length / 1024).toFixed(1)} KB to instance ${targetInstanceId}...`);
		const response = await control.sendTo("controller", new messages.ImportUploadedExportRequest({
			targetInstanceId,
			exportData,
			forceName: args.forceName || "player",
			platformName: args.platformName || null,
		})) as ReturnType<typeof messages.ImportUploadedExportRequest.Response.fromJSON>;
		if (!response.success) {
			throw new Error(response.error || "Import failed");
		}
		control.output.result(response, () => console.log(`Import started: "${response.platformName || "Unknown"}" on instance ${response.targetInstanceId}`));
	},
}));

surfaceExportCommands.add(new Command({
	definition: [
		"import-blueprint <targetInstanceId> <file>",
		"Build a new, paused space platform on a target instance from a Factorio space-platform blueprint string file and print the build report as JSON",
		(yargs: YargsLike) => {
			yargs.positional("targetInstanceId", { describe: "Target instance ID", type: "string" });
			yargs.positional("file", { describe: "Path to a file holding one blueprint string", type: "string" });
			yargs.option("name", { describe: "Platform name (default: the blueprint label)", type: "string" });
			yargs.option("planet", { describe: "Planet the platform is created at (default: nauvis)", type: "string" });
		},
	],
	handler: async function(args: { targetInstanceId: unknown; file: string; name?: string; planet?: string }, control: ControlLike) {
		const targetInstanceId = parseInstanceId(args.targetInstanceId, "targetInstanceId");
		const blueprintString = fs.readFileSync(args.file, "utf8").trim();
		await readPlatformBlueprint(blueprintString);
		const response = await control.sendTo("controller", new messages.ImportBlueprintRequest({
			targetInstanceId,
			blueprintString,
			platformName: args.name || null,
			targetPlanet: args.planet || null,
		})) as ReturnType<typeof messages.ImportBlueprintRequest.Response.fromJSON>;
		control.output.result(response, () => console.log(JSON.stringify(response, null, 2)));
		if (!response.success) throw new Error(`${response.failedStep ? `${response.failedStep}: ` : ""}${response.error || "Blueprint import failed"}`);
	},
}));

surfaceExportCommands.add(new Command({
	definition: [
		"start-transfer <sourceInstanceId> <sourcePlatformIndex> <targetInstanceId> [forceName]",
		"Start transfer through controller orchestration path (same path used by web UI)",
		(yargs: YargsLike) => {
			yargs.positional("sourceInstanceId", { describe: "Source instance ID", type: "number" });
			yargs.positional("sourcePlatformIndex", { describe: "Source platform index", type: "number" });
			yargs.positional("targetInstanceId", { describe: "Target instance ID", type: "number" });
			yargs.positional("forceName", { describe: "Force name", type: "string", default: "player" });
		},
	],
	handler: async function(args: { sourceInstanceId: number | string; sourcePlatformIndex: number | string; targetInstanceId: number | string; forceName?: string }, control: ControlLike) {
		const sourceInstanceId = Number(args.sourceInstanceId);
		const sourcePlatformIndex = Number(args.sourcePlatformIndex);
		const targetInstanceId = Number(args.targetInstanceId);
		if (Number.isNaN(sourceInstanceId) || Number.isNaN(sourcePlatformIndex) || Number.isNaN(targetInstanceId)) {
			throw new Error("sourceInstanceId, sourcePlatformIndex, and targetInstanceId must be numbers");
		}
		const response = await control.sendTo("controller", new messages.StartPlatformTransferRequest({
			sourceInstanceId,
			sourcePlatformIndex,
			targetInstanceId,
			forceName: args.forceName || "player",
		})) as ReturnType<typeof messages.StartPlatformTransferRequest.Response.fromJSON>;
		if (response.success) {
			control.output.result(response, () => console.log(`${response.message || "Transfer accepted"}: ${response.transferId || "pending"}`));
			return;
		}
		throw new Error(response.error || "Unknown transfer start failure");
	},
}));

surfaceExportCommands.add(new Command({
	definition: [
		"transfer <exportId> <instanceId>",
		"Send a stored export whose original platform is still locked for it; anything else is refused",
		(yargs: YargsLike) => {
			yargs.positional("exportId", { describe: "Stored export identifier", type: "string" });
			yargs.positional("instanceId", { describe: "ID of target instance", type: "number" });
		},
	],
	handler: async function(args: { exportId: string; instanceId: number | string }, control: ControlLike) {
		const targetInstanceId = Number(args.instanceId);
		if (Number.isNaN(targetInstanceId)) {
			throw new Error("instanceId must be a number");
		}
		const response = await control.sendTo("controller", new messages.TransferPlatformRequest({
			exportId: args.exportId,
			targetInstanceId,
		})) as ReturnType<typeof messages.TransferPlatformRequest.Response.fromJSON>;
		if (response.success) {
			control.output.result(response, () => console.log(`Transfer of ${args.exportId} to instance ${targetInstanceId} started: ${response.message || response.transferId || "accepted"}`));
			return;
		}
		throw new Error(response.error || "Unknown transfer failure");
	},
}));

surfaceExportCommands.add(new Command({
	definition: ["gateways", "Print the gateway links (pairs of instance ids whose Gateways reach each other) as JSON"],
	handler: async function(_args: Record<string, unknown>, control: ControlLike) {
		const response = await control.sendTo("controller", new messages.GetGatewaysRequest());
		control.output.result(response, () => console.log(JSON.stringify(response)));
	},
}));

export function parseInstanceId(value: unknown, label: string): number {
	const text = String(value ?? "");
	if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
		throw new Error(`${label} must be an instance id, not ${JSON.stringify(value)}`);
	}
	return Number(text);
}

surfaceExportCommands.add(new Command({
	definition: [
		"set-gateway-links <action> <instanceA> <instanceB>",
		"Link two servers so platforms on either reach the other through its Gateway, or unlink them; a link always works in both directions",
		(yargs: YargsLike) => {
			yargs.positional("action", { describe: "link or unlink", type: "string", choices: ["link", "unlink"] });
			yargs.positional("instanceA", { describe: "Instance id", type: "string" });
			yargs.positional("instanceB", { describe: "Instance id", type: "string" });
		},
	],
	handler: async function(args: { action: string; instanceA: unknown; instanceB: unknown }, control: ControlLike) {
		if (args.action !== "link" && args.action !== "unlink") throw new Error(`action must be link or unlink, not ${JSON.stringify(args.action)}`);
		const a = parseInstanceId(args.instanceA, "instanceA");
		const b = parseInstanceId(args.instanceB, "instanceB");
		if (a === b) throw new Error(`a server cannot be linked to itself (instance ${a})`);
		const pair: [number, number] = [a, b];
		const response = await control.sendTo("controller", new messages.SetGatewayLinkRequest(
			args.action === "link" ? { link: [pair], unlink: [] } : { link: [], unlink: [pair] })) as messages.SimpleResponse;
		if (!response.success) throw new Error(response.error || "The links were not changed, and the controller gave no reason");
		const result = { action: args.action, instances: pair, warning: response.error };
		control.output.result(result, () => console.log(JSON.stringify(result)));
	},
}));


export function addCommands(rootCommand: CommandTree): void {
	rootCommand.add(surfaceExportCommands);
}

export default async function loadCtlPlugin(context: CtlPluginContext) {
	context.hooks.addCommands.attach(context.plugin.name, addCommands);
}
