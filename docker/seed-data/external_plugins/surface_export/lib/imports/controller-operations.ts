import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Controller } from "@clusterio/controller";
import type * as lib from "@clusterio/lib";
import { timed, timedSync, timingContext } from "../history/timing.js";
import { stackOf } from "../common/failure-log.js";
import { isInstanceRouteRejection } from "../common/request-errors.js";
import { unreadableFile, type ControllerFile } from "../storage/controller-files.js";
import { JobObservationStopped } from "../transfers/transfer-orchestrator.js";
import { hasFailed, hasRecordedOutcome } from "../../shared/operation-lifecycle.js";
import { importableSnapshot } from "../../shared/snapshot.js";
import { DEFAULT_PLANET, planetNameError, platformNameError, readPlatformBlueprint } from "../../shared/blueprint-import.js";
import type { AuditRow } from "../history/audit-ledger.js";
import type {
	ActiveTransfer,
	OperationOptions,
	OperationType,
	PersistedTransactionLog,
	StoredExport,
} from "../common/controller-types.js";
import type { TransactionLogger } from "../history/transaction-logger.js";
import type { PlatformTree } from "../gateways/platform-tree.js";
import type { SubscriptionManager } from "../connections/subscription-manager.js";
import type { TransferOrchestrator } from "../transfers/transfer-orchestrator.js";
import type { ExportData, TransactionLogEntryModel } from "../../messages.js";
import * as messages from "../../messages.js";
import {
	buildImportMetrics,
	generateOperationId,
	getErrorMessage,
	makeCanonicalTransferId,
	normalizeExportMetrics,
} from "../../helpers.js";

export type SnapshotRequestEntry = { signature: string; result: Promise<messages.SimpleResponse> };

export type ImportUploadedExportResult = messages.SimpleResponse & {
	operationId?: string;
	platformName?: string;
	targetInstanceId?: number;
	outcomeUnknown?: boolean;
	message?: string;
};

export interface ControllerOperationsHost {
	readonly controller: Controller;
	readonly logger: lib.Logger;
	platformStorage: Map<string, StoredExport>;
	activeTransfers: Map<string, ActiveTransfer>;
	transactionLogs: Map<string, TransactionLogEntryModel[]>;
	persistedTransactionLogs: PersistedTransactionLog[];
	auditIndex: Map<string, AuditRow>;
	storageLoadError?: string | null;
	unsavedFiles?: Set<ControllerFile>;
	platformTree: PlatformTree;
	txLogger: TransactionLogger;
	subscriptions: SubscriptionManager;
	orchestrator: TransferOrchestrator;
	snapshotRequests?: Map<string, SnapshotRequestEntry>;
	importCompletions?: Map<string, Promise<void>>;
	requireRecoveryReady(instanceId: number): void;
	clusterPauseRefusal(instanceIds: number[]): string | null;
	autoPauseRefusal(instanceId: number, role: "source" | "destination"): Promise<string | null>;
	trackAdmission<T>(work: () => Promise<T>): Promise<T>;
	isInstanceOnline(instanceId: number): boolean;
	createOperationRecord(operationType: OperationType, options?: OperationOptions): Promise<ActiveTransfer>;
	observeUploadedImport?(request: messages.ImportUploadedExportOptions): Promise<ImportUploadedExportResult>;
	handleImportUploadedExportRequestMeasured(request: messages.ImportUploadedExportOptions): Promise<ImportUploadedExportResult>;
	handleImportBlueprintRequestAdmitted(request: messages.ImportBlueprintOptions): Promise<ReturnType<typeof messages.ImportBlueprintRequest.Response.fromJSON>>;
	handleExportPlatformForDownloadRequestMeasured(request: {
		sourceInstanceId: number;
		sourcePlatformIndex: number;
		sourcePlatformUid?: string;
		forceName?: string;
	}): Promise<messages.SimpleResponse & {
		operationId?: string;
		exportId?: string;
		platformName?: string;
		instanceId?: number;
		timestamp?: number;
		size?: number;
		exportData?: ExportData;
	}>;
}

export async function failOperation(
	host: Pick<ControllerOperationsHost, "txLogger" | "subscriptions" | "orchestrator">,
	operation: ActiveTransfer,
	eventType: string,
	message: string,
	extra: Record<string, unknown> = {},
): Promise<void> {
	operation.status = "failed";
	operation.error = operation.error || "";
	operation.failedAt = Date.now();
	host.txLogger.logTransactionEvent(operation.transferId, eventType, message, extra);
	host.subscriptions.emitTransferUpdate(operation);
	await host.txLogger.persistTransactionLog(operation.transferId);
	host.orchestrator.pruneOldTransfers();
}

export async function observeOperationRequest<T extends { success: boolean; error?: string }>(
	host: Pick<ControllerOperationsHost, "txLogger" | "trackAdmission" | "logger">,
	operationType: "import" | "export",
	request: object,
	work: () => Promise<T>,
): Promise<T> {
	const clock = host.txLogger.beginObservation(`request:${randomUUID()}`);
	const result = await host.trackAdmission(() => timingContext.run(clock, work));
	if (!result.success && !clock.operationId) {
		try {
			await host.txLogger.rejectObservation(
				clock.jobId,
				{ ...request, operationType },
				result.error || `${operationType === "import" ? "Import" : "Export"} request rejected`,
			);
		} catch (error) {
			host.logger.warn(`Rejected-request profiling failed: ${getErrorMessage(error)}`);
		}
	}
	return result;
}

export async function handleImportUploadedExportRequest(
	host: ControllerOperationsHost,
	request: messages.ImportUploadedExportOptions,
) {
	const observeUploaded = () => host.observeUploadedImport
		? host.observeUploadedImport(request)
		: observeOperationRequest(host, "import", request, () => host.handleImportUploadedExportRequestMeasured(request));
	if (!request.restoreExportId) return observeUploaded();
	if (!request.restoreRequestId || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(request.restoreRequestId)) {
		return { success: false, error: "Snapshot restoration requires a fresh request UUID" };
	}
	const id = `restore:${request.restoreRequestId}`;
	const signature = JSON.stringify([request.restoreExportId, request.targetInstanceId, request.forceName || "player", request.platformName || null, request.targetPlanet || null]);
	const snapshotRequests = (host.snapshotRequests ??= new Map());
	const pending = snapshotRequests.get(id);
	if (pending) return pending.signature === signature ? pending.result : { success: false, error: "This request already belongs to another import" };
	const prior = host.activeTransfers.get(id) || host.auditIndex.get(id)
		|| host.persistedTransactionLogs.find(log => log.transferId === id)?.transferInfo;
	if (prior) {
		if (prior.targetInstanceId !== request.targetInstanceId || prior.exportId !== request.restoreExportId) {
			return { success: false, error: "This restoration request already belongs to another import" };
		}
		return {
			success: !hasFailed(prior.status),
			operationId: id,
			platformName: prior.platformName,
			targetInstanceId: prior.targetInstanceId,
			error: prior.error || undefined,
			...(prior.status === "unknown" && { outcomeUnknown: true }),
		};
	}
	if (snapshotRequests.size >= 100) return { success: false, error: "Too many pending restorations" };
	const result = observeUploaded();
	snapshotRequests.set(id, { signature, result });
	try { return await result; } finally { snapshotRequests.delete(id); }
}

export async function handleImportBlueprintRequest(
	host: Pick<ControllerOperationsHost, "trackAdmission" | "handleImportBlueprintRequestAdmitted">,
	request: messages.ImportBlueprintOptions,
) {
	return host.trackAdmission(() => host.handleImportBlueprintRequestAdmitted(request));
}

export async function handleImportBlueprintRequestAdmitted(
	host: ControllerOperationsHost,
	request: messages.ImportBlueprintOptions,
) {
	const { targetInstanceId } = request;
	try { host.requireRecoveryReady(targetInstanceId); }
	catch (error) { return { success: false, error: getErrorMessage(error) }; }
	let label: string;
	try { label = (await readPlatformBlueprint(request.blueprintString)).label; }
	catch (error) { return { success: false, error: `The blueprint string was refused: ${getErrorMessage(error)}` }; }
	const platformName = request.platformName?.trim() || label || "Imported blueprint";
	const targetPlanet = request.targetPlanet || DEFAULT_PLANET;
	const refusal = platformNameError(platformName) ?? planetNameError(targetPlanet);
	if (refusal) return { success: false, error: refusal };

	const resolved = host.platformTree.resolveTargetInstance(targetInstanceId);
	if (!resolved) {
		return { success: false, error: `Target instance not found: ${targetInstanceId}` };
	}
	const clusterPaused = host.clusterPauseRefusal([resolved.id]);
	if (clusterPaused) return { success: false, error: `${clusterPaused} No platform was built.` };
	const pausedTarget = await host.autoPauseRefusal(resolved.id, "destination");
	if (pausedTarget) return { success: false, error: `${pausedTarget} No platform was built.` };
	if (!host.isInstanceOnline(resolved.id)) {
		return { success: false, error: `Destination instance ${resolved.id} is offline, unassigned, or unavailable` };
	}

	host.logger.info(`Blueprint import of "${platformName}" requested on instance ${resolved.id}`);
	try {
		const response = await host.controller.sendTo({ instanceId: resolved.id },
			new messages.ImportBlueprintPlatformRequest({ blueprintString: request.blueprintString, platformName, targetPlanet }),
		) as ReturnType<typeof messages.ImportBlueprintPlatformRequest.Response.fromJSON>;
		if (!response.success) host.logger.warn(`Blueprint import of "${platformName}" on instance ${resolved.id} failed: ${response.error}`);
		return { ...response, platformName, targetInstanceId: resolved.id };
	} catch (error) {
		host.logger.error(`Blueprint import of "${platformName}" on instance ${resolved.id} has no result: ${stackOf(error)}`);
		const answer = { success: false, platformName, targetInstanceId: resolved.id };
		if (isInstanceRouteRejection(error)) return { ...answer, error: `${getErrorMessage(error)} No platform was built.` };
		return {
			...answer,
			outcomeUnknown: true,
			error: "The server sent no result, so it is unknown whether the platform was built. "
				+ "Look at the platforms of that server before you try again.",
		};
	}
}

export async function handleImportUploadedExportRequestMeasured(
	host: ControllerOperationsHost,
	request: messages.ImportUploadedExportOptions,
): Promise<ImportUploadedExportResult> {
	const { targetInstanceId, forceName, platformName, targetPlanet, restoreExportId } = request;
	try { host.requireRecoveryReady(targetInstanceId); }
	catch (error) { return { success: false, error: getErrorMessage(error) }; }
	const snapshot = restoreExportId ? host.platformStorage.get(restoreExportId) : undefined;
	if (restoreExportId && !snapshot) {
		return { success: false, error: `${unreadableFile(host, "exports") ?? "This snapshot is no longer available."} No platform was imported.` };
	}
	const suppliedData = snapshot ? snapshot.exportData : request.exportData;
	let extracted;
	try { extracted = importableSnapshot(suppliedData); }
	catch (error) { return { success: false, error: getErrorMessage(error) }; }
	const exportData = extracted.payload;

	if (!exportData || typeof exportData !== "object" || Array.isArray(exportData)) {
		return { success: false, error: "exportData must be a non-null object" };
	}

	const resolved = host.platformTree.resolveTargetInstance(targetInstanceId);
	if (!resolved) {
		return { success: false, error: `Target instance not found: ${targetInstanceId}` };
	}
	const clusterPaused = host.clusterPauseRefusal([resolved.id]);
	if (clusterPaused) return { success: false, error: `${clusterPaused} No platform was imported.` };
	const pausedTarget = await host.autoPauseRefusal(resolved.id, "destination");
	if (pausedTarget) return { success: false, error: `${pausedTarget} No platform was imported.` };

	const importData: ExportData = { ...exportData };
	const validateSnapshot = Boolean(snapshot || extracted.fromBlackBox || importData._transferId);
	delete importData._sourceInstanceId;
	delete importData._transferId;
	delete importData._lineage;
	delete importData._lineageGeneration;
	importData._standaloneImport = true;
	importData._restoreSnapshot = validateSnapshot;
	if (platformName && String(platformName).trim()) {
		importData.platform_name = String(platformName).trim();
	}
	const resolvedForceName = forceName || importData?.platform?.force || "player";
	const operation = await host.createOperationRecord("import", {
		operationId: restoreExportId ? `restore:${request.restoreRequestId}` : undefined,
		platformName: importData.platform_name || "Imported platform",
		forceName: resolvedForceName,
		sourceInstanceId: -1,
		sourceInstanceName: snapshot ? "Restored snapshot" : "Imported JSON",
		exportId: restoreExportId || undefined,
		targetInstanceId: resolved.id,
	});
	(importData as Record<string, unknown>)._operationId = operation.transferId;
	const uploadExportId = generateOperationId("uploaded");
	const completedReply = () => hasRecordedOutcome(operation.status) ? {
		success: operation.status === "completed",
		operationId: operation.transferId,
		platformName: operation.platformName,
		targetInstanceId: resolved.id,
		error: operation.error || undefined,
	} : null;

	let dispatchAttempted = false;
	try {
		const payloadSizeBytes = timedSync("Payload serialization", () => Buffer.byteLength(JSON.stringify(importData), "utf8"));
		operation.artifactSizeBytes = payloadSizeBytes;
		host.txLogger.logTransactionEvent(operation.transferId, "import_requested",
			`Import requested for ${operation.platformName}`, {
				targetInstanceId: resolved.id,
				payloadSizeBytes,
				restoredFromExportId: restoreExportId || null,
			});
		host.subscriptions.emitTransferUpdate(operation);
		if (!host.isInstanceOnline(resolved.id)) {
			operation.error = `Destination instance ${resolved.id} is offline, unassigned, or unavailable`;
			await failOperation(host, operation, "import_failed", operation.error);
			return { success: false, operationId: operation.transferId, error: operation.error };
		}
		dispatchAttempted = true;
		const response = await timed("Clusterio request round trip", "round-trip", () => host.controller.sendTo(
			{ instanceId: resolved.id },
			new messages.ImportPlatformRequest({
				exportId: uploadExportId,
				exportData: importData,
				forceName: resolvedForceName,
				targetPlanet: targetPlanet ?? null,
			}),
		)) as messages.ImportResult & { platformName?: string; targetInstanceId?: number };
		const terminalReply = completedReply();
		if (terminalReply) return terminalReply;
		if (!response?.success && !response?.admissionUncertain) {
			const error = response?.error || "Import failed on target instance";
			operation.error = error;
			await failOperation(host, operation, "import_failed", `Import request failed: ${error}`, { error });
			return {
				success: false,
				operationId: operation.transferId,
				error,
				targetInstanceId: resolved.id,
			};
		}
		operation.status = "awaiting_completion";
		operation.destinationJobId = response.jobId;
		operation.jobEpoch = response.epoch;
		operation.platformName = response.platformName || importData.platform_name || operation.platformName;
		host.txLogger.logTransactionEvent(operation.transferId, "import_queued",
			`Import accepted by instance ${resolved.id}; awaiting completion callback`, {
				targetInstanceId: resolved.id,
				uploadExportId,
			});
		host.subscriptions.emitTransferUpdate(operation);
		await host.txLogger.persistTransactionLog(operation.transferId);

		return {
			success: true,
			operationId: operation.transferId,
			platformName: response.platformName || importData.platform_name || "Unknown",
			targetInstanceId: resolved.id,
			...(response.admissionUncertain && { outcomeUnknown: true }),
		};
	} catch (err: unknown) {
		const terminalReply = completedReply();
		if (terminalReply) return terminalReply;
		const errMsg = getErrorMessage(err);
		if (!dispatchAttempted || isInstanceRouteRejection(err)) {
			operation.error = errMsg;
			await failOperation(host, operation, "import_failed", `Import request rejected before dispatch: ${errMsg}`, { error: errMsg });
			return { success: false, operationId: operation.transferId, error: errMsg };
		}
		operation.status = "awaiting_completion";
		operation.jobObservation = { state: "unavailable", message: "Status unavailable", reason: errMsg };
		host.subscriptions.emitTransferUpdate(operation);
		await host.txLogger.persistTransactionLog(operation.transferId);
		return { success: true, outcomeUnknown: true, operationId: operation.transferId, message: "Import status unavailable; awaiting confirmation" };
	}
}

export async function handleExportPlatformForDownloadRequest(
	host: ControllerOperationsHost,
	request: { sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; forceName?: string },
) {
	return observeOperationRequest(host, "export", request, () => host.handleExportPlatformForDownloadRequestMeasured(request));
}

export async function handleExportPlatformForDownloadRequestMeasured(
	host: ControllerOperationsHost,
	request: { sourceInstanceId: number; sourcePlatformIndex: number; sourcePlatformUid?: string; forceName?: string },
) {
	const sourceInstanceId = Number(request.sourceInstanceId);
	host.requireRecoveryReady(sourceInstanceId);
	const sourcePlatformIndex = Number(request.sourcePlatformIndex);
	const forceName = request.forceName || "player";

	if (!Number.isInteger(sourceInstanceId)) {
		return { success: false, error: `Invalid source instance: ${request.sourceInstanceId}` };
	}
	if (!Number.isInteger(sourcePlatformIndex) || sourcePlatformIndex < 1) {
		return { success: false, error: `Invalid platform index: ${request.sourcePlatformIndex}` };
	}

	const sourceInstance = host.controller.instances.get(sourceInstanceId);
	if (!sourceInstance || sourceInstance.isDeleted) {
		return { success: false, error: `Unknown source instance ${sourceInstanceId}` };
	}
	const clusterPaused = host.clusterPauseRefusal([sourceInstanceId]);
	if (clusterPaused) return { success: false, error: `${clusterPaused} Nothing was locked or exported.` };
	const pausedSource = await host.autoPauseRefusal(sourceInstanceId, "source");
	if (pausedSource) return { success: false, error: `${pausedSource} Nothing was locked or exported.` };
	const platformUid = await host.platformTree.resolvePlatformUid(sourceInstanceId, sourcePlatformIndex, forceName, request.sourcePlatformUid);
	const operation = await host.createOperationRecord("export", {
		platformUid,
		platformName: `platform #${sourcePlatformIndex}`,
		platformIndex: sourcePlatformIndex,
		forceName,
		sourceInstanceId,
		targetInstanceId: -1,
		targetInstanceName: "Browser download",
	});
	host.txLogger.logTransactionEvent(operation.transferId, "export_requested",
		`Export requested from instance ${sourceInstanceId}, platform index ${sourcePlatformIndex}`, {
			sourceInstanceId,
			sourcePlatformIndex,
		});
	host.subscriptions.emitTransferUpdate(operation);

	let exportReplyReceived = false;
	try {
		const exportRequestStartMs = performance.now();
		const exportResponse = await timed("Clusterio request round trip", "round-trip", () => host.controller.sendTo(
			{ instanceId: sourceInstanceId },
			new messages.ExportPlatformRequest({
				operationId: operation.transferId,
				platformIndex: sourcePlatformIndex,
				platformUid,
				forceName,
				targetInstanceId: null,
			}),
		)) as messages.SimpleResponse & { exportId?: string; error?: string; admissionUncertain?: boolean };
		exportReplyReceived = true;
		const exportRequestMs = performance.now() - exportRequestStartMs;
		if (exportResponse?.admissionUncertain || !exportResponse || (exportResponse.success && !exportResponse.exportId)) {
			const error = exportResponse?.error || "Export admission is unconfirmed";
			await host.orchestrator.observeUnconfirmedExport(operation, error);
			return { success: false, operationId: operation.transferId, error };
		}
		if (!exportResponse?.success || !exportResponse.exportId) {
			const error = exportResponse?.error || "Export failed";
			operation.error = error;
			await failOperation(host, operation, "export_failed", `Export request failed: ${error}`, { error, exportRequestMs });
			return { success: false, operationId: operation.transferId, error };
		}
		const waitForStoreStartMs = performance.now();

		const canonicalExportId = makeCanonicalTransferId(sourceInstanceId, exportResponse.exportId);
		operation.exportId = canonicalExportId;
		operation.sourceExportId = exportResponse.exportId;
		const stored = await timed("Await artifact storage", "wait", () => host.orchestrator.waitForStoredExport(canonicalExportId));
		const waitForStoredMs = performance.now() - waitForStoreStartMs;
		operation.exportMetrics = normalizeExportMetrics({
			...(stored.exportMetrics || {}),
			requestExportAndLockMs: exportRequestMs,
			waitForControllerStoreMs: waitForStoredMs,
			controllerExportPrepTotalMs: exportRequestMs + waitForStoredMs,
		});
		await host.orchestrator.completeStoredExport(operation, stored);
		return {
			success: true,
			operationId: operation.transferId,
			exportId: stored.exportId,
			platformName: stored.platformName,
			instanceId: stored.instanceId,
			timestamp: stored.timestamp,
			size: stored.size ?? Buffer.byteLength(JSON.stringify(stored.exportData || {}), "utf8"),
			exportData: stored.exportData,
		};
	} catch (err: unknown) {
		const errMsg = getErrorMessage(err);
		if (err instanceof JobObservationStopped || (!exportReplyReceived && !isInstanceRouteRejection(err))) {
			await host.orchestrator.observeUnconfirmedExport(operation, errMsg);
			return { success: false, operationId: operation.transferId, error: errMsg };
		}
		operation.error = errMsg;
		await failOperation(host, operation, "export_failed", `Export failed: ${errMsg}`, { error: errMsg });
		return { success: false, operationId: operation.transferId, error: errMsg };
	}
}

export async function handleImportOperationCompleteEvent(
	host: ControllerOperationsHost,
	event: messages.ImportOperationCompleteEvent,
): Promise<void> {
	const operationId = event.operationId.trim();
	if (!operationId) return;
	host.importCompletions ??= new Map();
	const inFlight = host.importCompletions.get(operationId);
	if (inFlight) { await inFlight; return handleImportOperationCompleteEvent(host, event); }
	const settling = Promise.resolve().then(() => handleImportOperationCompleteMeasured(host, event, operationId));
	host.importCompletions.set(operationId, settling);
	try { await settling; } finally { host.importCompletions.delete(operationId); }
}

async function handleImportOperationCompleteMeasured(
	host: ControllerOperationsHost,
	event: messages.ImportOperationCompleteEvent,
	operationId: string,
): Promise<void> {
	let operation = host.activeTransfers.get(operationId);
	const retained = host.persistedTransactionLogs?.find(log => log.transferId === operationId);
	if (operation && (operation.operationType !== "import" || operation.targetInstanceId !== event.instanceId)) {
		host.logger.warn(`Ignoring mismatched import completion for ${operationId}`);
		return;
	}
	if (hasRecordedOutcome(operation?.status || retained?.transferInfo.status)) return;
	if (!operation) {
		operation = await host.createOperationRecord("import", {
			operationId,
			platformName: event.platformName || "Imported platform",
			sourceInstanceId: -1,
			sourceInstanceName: "Imported JSON",
			targetInstanceId: Number.isInteger(Number(event.instanceId)) ? Number(event.instanceId) : -1,
			startedAt: retained?.transferInfo.startedAt,
		});
		if (retained) {
			operation.arrivalWarnings = retained.transferInfo.arrivalWarnings ?? undefined;
			if (retained.events && !host.transactionLogs.has(operationId)) host.transactionLogs.set(operationId, [...retained.events]);
		}
		host.txLogger.logTransactionEvent(operation.transferId, "import_recovered",
			"Recovered import operation record from completion callback", {});
	}

	delete operation.jobObservation;
	operation.platformName = event.platformName || operation.platformName;
	if (Number.isInteger(Number(event.instanceId)) && Number(event.instanceId) > 0) {
		operation.targetInstanceId = Number(event.instanceId);
		operation.targetInstanceName = host.platformTree.resolveInstanceName(operation.targetInstanceId);
	}
	const importMetrics = buildImportMetrics(event.metrics, event.durationTicks ?? null);
	if (importMetrics && Number.isInteger(Number(event.entityCount)) && Number(event.entityCount) >= 0) {
		importMetrics.entities_created = Number(event.entityCount);
	}
	operation.importMetrics = (importMetrics || null) as messages.ImportMetrics | null;
	if (event.validation) {
		operation.validationResult = event.validation;
	}

	if (event.success) {
		operation.status = "completed";
		// An administrator can have closed the upload as unknown just before.
		operation.error = null;
		operation.completedAt = Date.now();
		const durationMs = host.txLogger.getObservedDuration(operation);
		host.txLogger.logTransactionEvent(operation.transferId, "import_completed",
			`Import completed on instance ${operation.targetInstanceId}`, {
				durationMs,
				importMetrics: operation.importMetrics,
			});
	} else {
		const error = event.error || "Import failed";
		operation.status = event.cleanupFailed ? "cleanup_failed" : "failed";
		operation.error = error;
		operation.failedAt = Date.now();
		operation.failedStage = event.failedStage as messages.ValidationResult["failedStage"];
		host.txLogger.logTransactionEvent(operation.transferId, "import_failed",
			`Import failed: ${error}`, {
				error,
				importMetrics: operation.importMetrics,
			});
	}

	host.subscriptions.emitTransferUpdate(operation);
	host.subscriptions.queueTreeBroadcast(operation.forceName || "player");
	await host.txLogger.persistTransactionLog(operation.transferId);
	host.orchestrator.pruneOldTransfers();
}
