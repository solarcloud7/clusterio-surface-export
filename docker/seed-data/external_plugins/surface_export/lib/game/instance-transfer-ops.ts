import fs from "fs";
import { randomUUID } from "node:crypto";
import type { Logger } from "@clusterio/lib";
import type { Instance } from "@clusterio/host";
import { timingContext, timed, timedSync } from "../history/timing.js";
import type { ExportData, ExportResult, ImportResult } from "../../messages.js";
import { UploadUncertain } from "./upload-session.js";
import * as messages from "../../messages.js";
import {
	getErrorMessage,
	coercePlatformIndex,
	isBenignUnlockError,
	makeCanonicalTransferId,
	parseCanonicalTransferId,
	PLUGIN_NAME,
} from "../../helpers.js";
import { readImportReport } from "../transfers/import-report.js";
import { readArrivalWarnings } from "../history/arrival-warnings.js";
import type { LuaInterface } from "./lua-interface.js";
import { parseSourceTransferLockStateJson } from "../transfers/source-lock-state.js";
import type { SourceRetirementJournal, SourceRetirement } from "../transfers/source-retirement-journal.js";
import { isGeneration, isLineage } from "../lineage/lineage-registry.js";
import type { InstanceRecoveryStatus } from "../../shared/recovery.js";
import { importBlueprint } from "../../shared/blueprint-import.js";
import { isDestinationGateFailureCode } from "../../shared/destination-gate.js";
import type { SourceRecoveryReplies } from "./instance-recovery.js";

export type PermissiveInstanceLink = {
	handle(messageClass: unknown, handler: (...args: never[]) => unknown): void;
	sendTo<T = messages.SimpleResponse & { transferId?: string; safeToUnlockSource?: boolean }>(dst: "controller", message: unknown): Promise<T>;
};

export interface InstanceTransferOpsHost {
	readonly instance: Instance;
	readonly link: PermissiveInstanceLink;
	readonly logger: Logger;
	lua: LuaInterface;
	retirementJournal: SourceRetirementJournal;
	recoveryStatus?: InstanceRecoveryStatus;
	blueprintImportRunning: boolean;
	inFlightImports?: Map<string, number>;
	withTiming<T>(jobId: string, exportId: string | undefined, stage: string, fn: () => Promise<T>): Promise<T>;
	assertRecoveryRuntime(epoch: string): void;
	normalizeRconScalarResult(value: unknown): string;
	isInvalidExportId(exportId: string | null | undefined): boolean;
	sourceRecoveryCall<Action extends keyof SourceRecoveryReplies>(action: Action, ...args: Array<string | number | boolean | null>): Promise<SourceRecoveryReplies[Action]>;
	handlePlatformStateChanged(data: Record<string, unknown>): Promise<void>;
	getExportData(exportId: string): Promise<ExportData | null>;
	exportPlatform(platformIndex: number, forceName?: string, targetInstanceId?: number | null, operationId?: string, platformUid?: string): Promise<ExportResult>;
	importPlatform(exportData: ExportData, forceName?: string): Promise<ImportResult>;
	importPlatformFromFile(filename: string, platformName?: string | null, forceName?: string, requestedBy?: number | null): Promise<ImportResult>;
	handleGetSourceTransferLockState(request: { transferId: string; platformIndex: number; platformName: string; forceName?: string }): Promise<{ state: string; transferId: string | null; error?: string | null }>;
	handleExportCompleteMeasured(data: Record<string, unknown>): Promise<void>;
	handleImportPlatformRequestMeasured(request: { exportData: ExportData; forceName?: string; targetPlanet?: string | null }): Promise<ImportResult>;
	handleImportCompleteValidationMeasured(data: Record<string, unknown>): Promise<void>;
	handleDeleteSourcePlatformMeasured(request: { platformIndex: number; platformName: string; forceName?: string; exportId?: string | null }): Promise<messages.SimpleResponse & { passengers?: messages.PassengerManifestEntry[] }>;
	handleUnlockSourcePlatformMeasured(request: { platformIndex: number; platformName?: string; operationId?: string }): Promise<messages.SimpleResponse>;
}

export async function handleExportComplete(host: InstanceTransferOpsHost, data: Record<string, unknown>) {
	return host.withTiming(String(data.export_id || "export-completion"), String(data.export_id || ""), "handleExportComplete", () => host.handleExportCompleteMeasured(data));
}

export async function handleExportCompleteMeasured(host: InstanceTransferOpsHost, data: Record<string, unknown>) {
	const exportId = String(data.export_id || "").trim();
	host.logger.info(`Export complete send_json event received: export_id=${exportId}, platform=${data.platform_name}`);
	host.logger.verbose(`  destination_instance_id=${data.destination_instance_id} (type=${typeof data.destination_instance_id})`);
	host.logger.verbose(`  this.i.id=${host.instance.id} (type=${typeof host.instance.id})`);
	host.logger.info(`Platform export completed: ${exportId} (${data.platform_name})`);

	if (host.isInvalidExportId(exportId)) {
		host.logger.error(`Export completion send_json payload contained invalid export ID: ${JSON.stringify(data.export_id)}`);
		return;
	}

	let sending = false;
	try {
		const exportData = await host.getExportData(exportId);
		if (!exportData) throw new Error("the export is no longer in the game");

		sending = true;
		const sourcePlatformIndex = Number(data.platform_index);
		await host.instance.sendTo("controller", new messages.PlatformExportEvent({
			exportId,
			platformName: String(data.platform_name || ""),
			platformIndex: Number.isInteger(sourcePlatformIndex) ? sourcePlatformIndex : null,
			instanceId: host.instance.id,
			exportData: exportData,
			timestamp: Date.now(),
			exportMetrics: data.export_metrics || null,
		}));
		host.logger.info(`Sent platform export ${exportId} to controller`);

		if (data.destination_instance_id) {
			if (data.operation_id) {
				host.logger.info(`Skipping instance auto-transfer for controller-managed export ${exportId}`);
				return;
			}
			host.logger.info(`Auto-transfer requested: dest_instance_id=${data.destination_instance_id} (type=${typeof data.destination_instance_id})`);
			await startControllerTransfer(host, exportId, Number(data.destination_instance_id), Number(data.platform_index), String(data.platform_name || "unknown"));
		}
	} catch (err: unknown) {
		const reason = getErrorMessage(err);
		host.logger.error(`Error handling export completion for ${exportId}: ${reason}`);
		if (!data.destination_instance_id || data.operation_id) return;
		// A failed send may still have reached the controller, so only a failed read may suggest an unlock.
		await printTransferFailure(host, sending
			? `The result of the transfer of platform '${data.platform_name}' is unknown: ${reason}. Keep the platform locked until an administrator has established its ownership through recovery (docs/admins/recovery.md).`
			: `The transfer of platform '${data.platform_name}' stopped and nothing was sent: its export could not be read (${reason}). The platform is still locked; an administrator can release it with /unlock-platform ${data.platform_index}`);
	}
}

export async function startControllerTransfer(host: InstanceTransferOpsHost, exportId: string, targetInstanceId: number, platformIndex: number, platformName: string) {
	const canonicalExportId = makeCanonicalTransferId(host.instance.id, exportId);
	host.logger.info(`  Sending TransferPlatformRequest to controller: exportId=${canonicalExportId}, targetInstanceId=${targetInstanceId}`);

	const transferResponse = await host.link.sendTo(
		"controller",
		new messages.TransferPlatformRequest({
			exportId: canonicalExportId,
			targetInstanceId,
			sourceInstanceId: host.instance.id,
			sourceExportId: exportId,
		}),
	);

	if (transferResponse.success) {
		host.logger.info(`Transfer initiated: ${transferResponse.transferId}`);
		return;
	}
	host.logger.error(`Transfer failed: ${transferResponse.error}`);

	let released = false;
	if (transferResponse.safeToUnlockSource === true) {
		if (Number.isInteger(platformIndex)) {
			const unlockResult = String(await host.lua.unlockPlatform(platformIndex, undefined, exportId)).trim();
			released = unlockResult.startsWith("SUCCESS") || isBenignUnlockError(unlockResult);
			if (unlockResult.startsWith("SUCCESS")) {
				host.logger.info(`Source platform ${platformIndex} unlocked after refused transfer`);
			} else if (released) {
				host.logger.info(`Source platform ${platformIndex} was already unlocked (${unlockResult})`);
			} else {
				host.logger.error(`Unlock after refused transfer did NOT succeed (${unlockResult}); `
					+ "the source stays locked until an administrator releases it");
			}
		} else {
			host.logger.warn("Cannot unlock after failed transfer — no valid platform_index available");
		}
	} else {
		// The controller may have cancelled the transfer and released the platform itself. Only the game knows.
		released = (await host.handleGetSourceTransferLockState({ transferId: exportId, platformIndex, platformName })).state === "unlocked";
	}

	const refusal = transferResponse.error || "the controller gave no reason";
	await reportRouteTransferFailure(host, exportId, refusal);
	await printTransferFailure(host, released ? `Platform '${platformName}' aborted transfer: ${refusal}`
		: `The transfer of platform '${platformName}' stopped: ${refusal.replace(/[.\s]+$/, "")}. The platform stays locked. `
			+ "An administrator has to find out where it is before it can fly again (docs/admins/recovery.md).");
}

export async function printTransferFailure(host: Pick<InstanceTransferOpsHost, "lua" | "logger">, message: string) {
	try {
		await host.lua.printToGame(message, "{1, 0.3, 0.3}");
	} catch (err: unknown) {
		host.logger.warn(`Could not print the transfer failure in game: ${getErrorMessage(err)}`);
	}
}

export async function reportRouteTransferFailure(host: Pick<InstanceTransferOpsHost, "lua" | "logger">, jobId: string, failure: string) {
	try {
		const result = await host.lua.routeTransferFailed(jobId, failure);
		if (result?.success === false) host.logger.warn(`The planet route refused the failure of transfer ${jobId}: ${result.error ?? "no reason"}`);
	} catch (err: unknown) {
		host.logger.warn(`Could not hand the failure of transfer ${jobId} to the planet route: ${getErrorMessage(err)}`);
	}
}

export async function handleImportFileRequest(host: InstanceTransferOpsHost, data: Record<string, unknown>) {
	host.logger.info(`Received import file request: ${data.filename}`);
	const filename = String(data.filename || "");
	const player = typeof data.requested_by === "number" ? data.requested_by : null; // none for the server console

	try {
		const result = await host.importPlatformFromFile(
			filename,
			typeof data.platform_name === "string" ? data.platform_name : null,
			typeof data.force_name === "string" ? data.force_name : "player",
			player,
		);

		// Once the game has accepted an import, it tells the player itself how it ended.
		if (result.success || player === null) return;
		await host.lua.printToPlayer(player, result.admissionUncertain
			? `It is unknown whether the import of '${filename}' started. If it did, you will still be told here how it ended. `
				+ "Look for the platform before you try again. The server log gives the reason."
			: `The import of '${filename}' failed: ${result.error}`);
	} catch (err: unknown) {
		host.logger.error(`Error handling import file request: ${getErrorMessage(err)}`);
	}
}

export async function exportPlatform(
	host: InstanceTransferOpsHost,
	platformIndex: number,
	forceName = "player",
	targetInstanceId: number | null = null,
	operationId?: string,
	platformUid?: string,
): Promise<ExportResult> {
	const resolvedTargetId = Number(targetInstanceId);
	const hasTargetInstance = Number.isInteger(resolvedTargetId) && resolvedTargetId > 0;
	const targetArg = hasTargetInstance ? String(resolvedTargetId) : "nil";
	host.logger.info(`Exporting platform index ${platformIndex} for force "${forceName}" (targetInstanceId=${targetArg})`);

	try {
		const rconResult = await host.lua.exportPlatform(platformIndex, forceName, targetArg, operationId, platformUid);
		host.logger.info(`Export RCON result: ${rconResult}`);
		const exportResult = host.normalizeRconScalarResult(rconResult);
		const clock = timingContext.getStore();
		if (clock) { clock.exportId = exportResult; clock.bind(clock.jobId); }
		if (!exportResult || exportResult.toLowerCase() === "nil") {
			return { success: false, admissionUncertain: true, error: "Export admission unconfirmed - no export_id returned" };
		}
		// The reason can name a platform whose name has a line break, so the last line alone does not show the refusal.
		const failed = /^EXPORT_FAILED(?::([\s\S]*))?/im.exec(String(rconResult ?? ""));
		if (failed) {
			const reason = (failed[1] ?? "").trim().replace(/\s*[\r\n]+\s*/g, " ");
			if (hasTargetInstance && reason) return { success: false, error: reason };
			return { success: false, error: reason ? `Export failed - ${reason}` : "Export failed" };
		}

		const exportId = exportResult.trim();
		if (host.isInvalidExportId(exportId)) {
			return { success: false, admissionUncertain: true, error: "Export admission unconfirmed - invalid export_id returned" };
		}
		host.logger.info(`Export queued: ${exportId}`);

		return { success: true, exportId };
	} catch (err: unknown) {
		const errMsg = getErrorMessage(err);
		host.logger.error(`Export failed: ${errMsg}`);
		return { success: false, admissionUncertain: true, error: errMsg };
	}
}

export async function handleReadExportRequest(
	host: InstanceTransferOpsHost,
	request: messages.ReadExportRequest,
): Promise<ReturnType<typeof messages.ReadExportRequest.Response.fromJSON>> {
	host.assertRecoveryRuntime(request.epoch);
	if (host.recoveryStatus?.state !== "ready") throw new Error("Source runtime is not ready");
	const exportData = await host.withTiming(request.exportId, request.exportId, "Retained export retrieval",
		() => host.getExportData(request.exportId));
	host.assertRecoveryRuntime(request.epoch);
	return exportData ? { success: true, exportId: request.exportId, epoch: request.epoch, exportData }
		: { success: false, error: "Completed export payload is no longer available in the source cache" };
}

export async function getExportData(host: InstanceTransferOpsHost, exportId: string): Promise<ExportData | null> {
	const safeExportId = String(exportId || "").trim();
	if (host.isInvalidExportId(safeExportId)) throw new Error(`Invalid export ID: ${JSON.stringify(exportId)}`);
	const exportData = await host.lua.getExportJson(safeExportId);
	if (!exportData) return null;

	if (exportData.compressed && exportData.payload) {
		const compressedSize = ((exportData.payload as string).length / 1024).toFixed(1);
		host.logger.info(`Retrieved compressed export: ${compressedSize} KB (${exportData.compression})`);
	} else {
		const jsonSize = (JSON.stringify(exportData).length / 1024).toFixed(1);
		host.logger.info(`Retrieved uncompressed export: ${jsonSize} KB`);
	}

	return exportData as ExportData;
}

export async function importPlatform(host: InstanceTransferOpsHost, exportData: ExportData, forceName = "player"): Promise<ImportResult> {
	const platformName = exportData.platform_name || `Imported_${Date.now()}`;
	host.logger.info(`Importing platform "${platformName}" for force "${forceName}"`);

	try {
		const jsonData = timedSync("Payload serialization", () => JSON.stringify(exportData));
		const sizeKB = (jsonData.length / 1024).toFixed(1);

		if (exportData.compressed) {
			host.logger.info(`Import data size: ${sizeKB} KB (compressed with ${exportData.compression})`);
		} else {
			host.logger.info(`Import data size: ${sizeKB} KB (uncompressed)`);
		}

		const receipt = await timed("RCON payload upload", "round-trip", () => host.lua.importPlatformChunked(platformName, forceName, exportData));

		host.logger.info("All chunks sent, import queued for async processing");
		return { success: true, jobId: receipt.jobId, epoch: receipt.epoch, attemptId: receipt.attemptId };

	} catch (err: unknown) {
		if (err instanceof UploadUncertain) return { success: false, admissionUncertain: true,
			error: err.message, jobId: err.jobId, epoch: err.epoch, attemptId: err.attemptId };
		const errMsg = getErrorMessage(err);
		host.logger.error(`Import failed: ${errMsg}`);
		return { success: false, error: errMsg };
	}
}

/** The error is for the player. Its cause is for the log. */
async function readImportFile(host: Pick<InstanceTransferOpsHost, "instance" | "logger">, filename: string): Promise<ExportData> {
	const scriptOutputPath = host.instance.path("script-output", filename);
	host.logger.verbose(`Reading file from: ${scriptOutputPath}`);
	let fileContent: string;
	try {
		fileContent = await fs.promises.readFile(scriptOutputPath, "utf8");
	} catch (err: unknown) {
		throw new Error((err as NodeJS.ErrnoException).code === "ENOENT"
			? `There is no file '${filename}' in the script-output folder of this server.`
			: `The file '${filename}' could not be read. The server log gives the reason.`, { cause: err });
	}
	host.logger.info(`File loaded: ${(fileContent.length / 1024).toFixed(1)} KB`);
	try {
		const exportData: unknown = JSON.parse(fileContent);
		if (!exportData || typeof exportData !== "object" || Array.isArray(exportData)) throw new Error("It holds no JSON object");
		return exportData as ExportData;
	} catch (err: unknown) {
		throw new Error(`The file '${filename}' is not an exported platform.`, { cause: err });
	}
}

/** requestedBy: the number of the player in the game who is told how the import ended. */
export async function importPlatformFromFile(
	host: InstanceTransferOpsHost,
	filename: string,
	platformName: string | null = null,
	forceName = "player",
	requestedBy: number | null = null,
): Promise<ImportResult> {
	host.logger.info(`Importing platform from file "${filename}" for force "${forceName}"`);

	try {
		const exportData = await readImportFile(host, filename);
		const targetPlatformName = platformName || exportData.platform_name || `Imported_${Date.now()}`;

		exportData._operationId = `file-import:${randomUUID()}`;
		exportData._standaloneImport = true;
		delete exportData._transferId;
		delete exportData._sourceInstanceId;
		delete exportData._lineage;
		delete exportData._lineageGeneration;
		delete exportData._requestedBy;
		if (requestedBy !== null) exportData._requestedBy = requestedBy;
		const receipt = await host.lua.importPlatformChunked(targetPlatformName, forceName, exportData);

		host.logger.info("Platform import chunks sent successfully");

		return { success: true, jobId: receipt.jobId, epoch: receipt.epoch, attemptId: receipt.attemptId };

	} catch (err: unknown) {
		const errMsg = getErrorMessage(err);
		const cause = err instanceof Error && err.cause ? ` (${getErrorMessage(err.cause)})` : "";
		host.logger.error(`Import from file failed: ${errMsg}${cause}`);
		if (err instanceof UploadUncertain) return { success: false, admissionUncertain: true,
			error: err.message, jobId: err.jobId, epoch: err.epoch, attemptId: err.attemptId };
		return { success: false, error: errMsg };
	}
}

export async function handleExportPlatformRequest(
	host: InstanceTransferOpsHost,
	request: { operationId?: string; platformUid?: string; platformIndex: number; forceName?: string; targetInstanceId?: number | null },
) {
	return host.withTiming(request.operationId || `export-request:${randomUUID()}`, undefined, "Export request handling", () =>
		host.exportPlatform(request.platformIndex, request.forceName, request.targetInstanceId ?? null, request.operationId, request.platformUid));
}

export async function handleImportBlueprintPlatformRequest(
	host: InstanceTransferOpsHost,
	request: { blueprintString: string; platformName: string; targetPlanet: string },
): Promise<ReturnType<typeof messages.ImportBlueprintPlatformRequest.Response.fromJSON>> {
	if (host.blueprintImportRunning) return { success: false, error: "Another blueprint import is running on this instance; retry when it has finished", failedStep: null, report: null };
	host.blueprintImportRunning = true;
	host.logger.info(`Blueprint import of "${request.platformName}" at ${request.targetPlanet} started`);
	try {
		const result = await importBlueprint({
			text: request.blueprintString,
			name: request.platformName,
			planet: request.targetPlanet,
			send: command => host.instance.sendRcon(command, false, PLUGIN_NAME),
			log: line => host.logger.verbose(`Blueprint import: ${line}`),
		});
		if (result.success) host.logger.info(`Blueprint import of "${request.platformName}" finished: ${result.report.entitiesBuilt}/${result.report.entitiesExpected} entities, ${result.report.ghostsLeft} ghosts left`);
		else host.logger.error(`Blueprint import of "${request.platformName}" failed${result.failedStep ? ` at ${result.failedStep}` : ""}: ${result.error}`);
		return result;
	} finally {
		host.blueprintImportRunning = false;
	}
}

export async function handleImportPlatformRequest(
	host: InstanceTransferOpsHost,
	request: { exportData: ExportData; forceName?: string; targetPlanet?: string | null },
) {
	return host.withTiming(String(request.exportData?._operationId || request.exportData?._transferId || "unassociated-import"), undefined, "Import request handling", () => host.handleImportPlatformRequestMeasured(request));
}

export async function handleImportPlatformRequestMeasured(
	host: InstanceTransferOpsHost,
	request: { exportData: ExportData; forceName?: string; targetPlanet?: string | null },
) {
	const operationId = String(request.exportData?._operationId || request.exportData?._transferId || "");
	const hasTransferId = Boolean(request.exportData && request.exportData._transferId);
	const dataSize = request.exportData ? JSON.stringify(request.exportData).length : 0;
	host.logger.info(`ImportPlatformRequest received: force=${request.forceName}, isTransfer=${hasTransferId}, dataSize=${(dataSize / 1024).toFixed(1)}KB, targetPlanet=${request.targetPlanet ?? "default"}`);
	if (hasTransferId) {
		host.logger.info(`  transfer_id=${request.exportData._transferId}, source_instance=${request.exportData._sourceInstanceId}`);
	}
	if (request.targetPlanet) {
		(request.exportData as Record<string, unknown>)._targetPlanet = request.targetPlanet;
	}
	const inFlight = (host.inFlightImports ??= new Map<string, number>());
	if (operationId) inFlight.set(operationId, (inFlight.get(operationId) ?? 0) + 1);
	try {
		return await host.importPlatform(request.exportData, request.forceName || "player");
	} finally {
		if (operationId) {
			const remaining = (inFlight.get(operationId) ?? 1) - 1;
			if (remaining <= 0) inFlight.delete(operationId);
			else inFlight.set(operationId, remaining);
		}
	}
}

export async function handleImportCompleteValidation(host: InstanceTransferOpsHost, data: Record<string, unknown>) {
	return host.withTiming(String(data.operation_id || data.transfer_id || "import-completion"), undefined, "handleImportCompleteValidation", () => host.handleImportCompleteValidationMeasured(data));
}

export async function handleImportCompleteValidationMeasured(host: InstanceTransferOpsHost, data: Record<string, unknown>) {
	host.logger.info(`Import completed for ${data.platform_name}, performing validation`);
	if (data.metrics) host.logger.info(`Import metrics: ${JSON.stringify(data.metrics)}`);

	const report = readImportReport(data, host.instance.id);
	if (!report) {
		host.logger.warn(`Import completed but missing transfer metadata, skipping validation. Received keys: ${Object.keys(data).join(", ")}`);
		host.logger.warn(`  transfer_id=${data.transfer_id} (type=${typeof data.transfer_id}), source_instance_id=${data.source_instance_id} (type=${typeof data.source_instance_id})`);
		return;
	}

	// A lost report is not a verdict. The game keeps it, and the controller asks for it.
	if (report.kind === "transfer") {
		const { event } = report;
		try {
			await host.instance.sendTo("controller", new messages.TransferValidationEvent(event));
			host.logger.info(`Validation event sent for transfer ${event.transferId}: success=${event.success}`);
		} catch (err: unknown) {
			host.logger.error(`Failed to send the validation of transfer ${event.transferId}; the controller asks for it: ${getErrorMessage(err)}`);
		}
		return;
	}

	const { event } = report;
	if (!event.success) host.logger.error(`Import operation ${event.operationId} FAILED on ${data.platform_name}: ${event.error}`);
	try {
		await host.instance.sendTo("controller", new messages.ImportOperationCompleteEvent(event));
		await host.handlePlatformStateChanged({ platform_name: event.platformName, force_name: report.forceName });
	} catch (emitErr: unknown) {
		host.logger.error(`Failed to forward import operation completion for ${event.operationId}: ${getErrorMessage(emitErr)}`);
	}
}

export async function handleDestinationTransferGate(
	host: InstanceTransferOpsHost,
	request: { transferId: string; action: "verify" | "go_live" | "discard"; passengers?: messages.PassengerManifestEntry[] },
): Promise<ReturnType<typeof messages.DestinationTransferGateRequest.Response.fromJSON>> {
	return host.withTiming(request.transferId, undefined, "Destination transfer gate", async () => {
		try {
			const response = JSON.parse(await host.lua.destinationTransferGate(request.transferId, request.action, request.passengers));
			if (response.success !== true) {
				return {
					success: false,
					error: String(response.error || "Destination gate refused"),
					...(isDestinationGateFailureCode(response.code) ? { code: response.code } : {}),
				};
			}
			if (request.action !== "verify") {
				const warnings = readArrivalWarnings(response.result?.warnings);
				const name = request.action === "go_live" ? response.result?.platform_name : undefined;
				return { success: true, ...(warnings.length ? { warnings } : {}),
					...(typeof name === "string" ? { arrivalName: name } : {}) };
			}
			const reply: ReturnType<typeof messages.DestinationTransferGateRequest.Response.fromJSON> = { success: true };
			if (isLineage(response.lineage) && isGeneration(response.generation)) { reply.lineage = response.lineage; reply.generation = response.generation; }
			if (response.localCopy === true) reply.localCopy = true;
			return reply;
		} catch (error) {
			return { success: false, error: getErrorMessage(error) };
		}
	});
}

export async function handleDeleteSourcePlatform(
	host: InstanceTransferOpsHost,
	request: { platformIndex: number; platformName: string; forceName?: string; exportId?: string | null },
) {
	return host.withTiming(request.exportId ? makeCanonicalTransferId(host.instance.id, request.exportId) : "source-delete", request.exportId ?? undefined, "handleDeleteSourcePlatform", () => host.handleDeleteSourcePlatformMeasured(request));
}

export async function handleDeleteSourcePlatformMeasured(
	host: InstanceTransferOpsHost,
	request: { platformIndex: number; platformName: string; forceName?: string; exportId?: string | null },
): Promise<messages.SimpleResponse & { passengers?: messages.PassengerManifestEntry[] }> {
	const platformIndex = coercePlatformIndex(request.platformIndex);
	host.logger.info(`Deleting source platform: index ${platformIndex} ('${request.platformName}', export ${request.exportId ?? "—"})`);

	if (platformIndex === null) {
		const error = `invalid platformIndex: ${String(request.platformIndex)}`;
		host.logger.error(`Refusing source delete — ${error}`);
		return { success: false, error };
	}

	try {
		if (!request.exportId) return { success: false, error: "Source retirement requires an export identity" };
		const forceName = String(request.forceName || "player");
		const identity = await host.sourceRecoveryCall("identity", platformIndex, forceName, request.exportId);
		let retirement: SourceRetirement;
		if (identity.missing === true) {
			const prior = host.retirementJournal.snapshot().retirements.find(record => record.exportId === request.exportId
				&& record.platformIndex === platformIndex && record.forceName === forceName);
			if (!prior) return { success: false, error: "Missing source has no external retirement evidence" };
			retirement = prior;
		} else {
			retirement = { platformUid: identity.platformUid, surfaceIndex: identity.surfaceIndex,
				platformIndex, forceName, exportId: request.exportId,
				...(isLineage(identity.lineage) && isGeneration(identity.generation) ? { lineage: identity.lineage, generation: identity.generation } : {}),
				...(Number.isSafeInteger(identity.hubUnitNumber) && identity.hubUnitNumber! > 0 ? { hubUnitNumber: identity.hubUnitNumber } : {}) };
			await host.retirementJournal.retire(retirement);
		}
		const result = await host.lua.deleteSourcePlatform(
			platformIndex,
			String(request.platformName || ""),
			String(request.forceName || "player"),
			request.exportId ?? null,
			retirement.platformUid,
		);

		const trimmedResult = result.trim();
		if (trimmedResult === "SUCCESS") {
			host.logger.info(`Platform ${request.platformName} deleted successfully`);
			let passengers: messages.PassengerManifestEntry[];
			try {
				passengers = await host.lua.passengerManifest(request.exportId);
			} catch (err: unknown) {
				const error = `Source deleted; passenger manifest unavailable: ${getErrorMessage(err)}`;
				host.logger.error(error);
				return { success: false, error };
			}
			return { success: true, passengers };
		}
		const error = trimmedResult.replace("ERROR:", "");
		host.logger.error(`Failed to delete platform: ${error}`);
		return { success: false, error };

	} catch (err: unknown) {
		const errMsg = getErrorMessage(err);
		host.logger.error(`Error deleting platform: ${errMsg}`);
		return { success: false, error: errMsg };
	}
}

export async function handleUnlockSourcePlatform(
	host: InstanceTransferOpsHost,
	request: { platformIndex: number; platformName?: string; operationId?: string },
) {
	return host.withTiming(request.operationId || `unlock:${randomUUID()}`, undefined, "Source unlock handling", () => host.handleUnlockSourcePlatformMeasured(request));
}

export async function handleUnlockSourcePlatformMeasured(
	host: InstanceTransferOpsHost,
	request: { platformIndex: number; platformName?: string; operationId?: string },
) {
	const platformIndex = coercePlatformIndex(request.platformIndex);
	host.logger.info(`Unlocking source platform for rollback: index ${platformIndex}`);

	if (platformIndex === null) {
		const error = `invalid platformIndex: ${String(request.platformIndex)}`;
		host.logger.warn(`Cannot unlock — ${error}`);
		return { success: false, error };
	}

	try {
		const identity = request.operationId ? parseCanonicalTransferId(request.operationId) : null;
		const sourceJobId = identity?.sourceInstanceId === host.instance.id ? identity.sourceJobId : undefined;
		if (!sourceJobId) return { success: false, error: "Source unlock requires this instance's canonical job identity" };
		const result = await host.lua.unlockPlatform(platformIndex, undefined, sourceJobId);

		if (result.trim() === "SUCCESS") {
			host.logger.info(`Platform index ${platformIndex} unlocked successfully`);
			return { success: true };
		}
		const error = result.trim().replace("ERROR:", "");
		host.logger.warn(`Failed to unlock platform: ${error}`);
		return { success: false, error };

	} catch (err: unknown) {
		const errMsg = getErrorMessage(err);
		host.logger.error(`Error unlocking platform: ${errMsg}`);
		return { success: false, error: errMsg };
	}
}

export async function handleGetSourceTransferLockState(
	host: InstanceTransferOpsHost,
	request: { transferId: string; platformIndex: number; platformName: string; forceName?: string },
) {
	const platformIndex = coercePlatformIndex(request.platformIndex);
	if (platformIndex === null) {
		return { state: "identity_mismatch", transferId: request.transferId, error: `invalid platformIndex: ${String(request.platformIndex)}` };
	}
	try {
		const result = await host.lua.getSourceTransferLockState(
			request.transferId,
			platformIndex,
			String(request.platformName || ""),
			String(request.forceName || "player"),
		);
		return parseSourceTransferLockStateJson(result.trim());
	} catch (err: unknown) {
		return { state: "unknown/offline", transferId: request.transferId, error: getErrorMessage(err) };
	}
}

export async function handleTransferStatusUpdate(
	host: InstanceTransferOpsHost,
	request: { transferId?: string; message: string; color?: string | null },
) {
	host.logger.info(`Transfer status: ${request.message}`);
	const identity = parseCanonicalTransferId(request.transferId);
	if (identity?.sourceInstanceId === host.instance.id) await reportRouteTransferFailure(host, identity.sourceJobId, String(request.message ?? ""));

	try {
		const colorMap: Record<string, string> = {
			green: "{0, 1, 0}",
			yellow: "{1, 1, 0}",
			red: "{1, 0, 0}",
			blue: "{0, 0.5, 1}",
			white: "{1, 1, 1}",
		};

		const colorCode = colorMap[request.color || ""] || "{1, 1, 1}";

		await host.lua.printToGame(String(request.message ?? ""), colorCode);

		return { success: true };

	} catch (err: unknown) {
		const errMsg = getErrorMessage(err);
		host.logger.error(`Error displaying transfer status: ${errMsg}`);
		return { success: false, error: errMsg };
	}
}
