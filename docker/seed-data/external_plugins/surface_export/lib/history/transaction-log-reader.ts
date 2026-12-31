import type { Controller } from "@clusterio/controller";
import { unavailableEvidence } from "./entity-evidence.js";
import { unreadableFile, type ControllerFile } from "../storage/controller-files.js";
import type { AuditRow } from "./audit-ledger.js";
import type { ActiveTransfer, PersistedTransactionLog } from "../common/controller-types.js";
import type { TransactionLogEntryModel } from "../../messages.js";
import * as messages from "../../messages.js";
import { getErrorMessage } from "../../helpers.js";

export interface TransactionLogReaderHost {
	readonly controller?: Controller;
	readonly c?: Pick<Controller, "sendTo">;
	activeTransfers: Map<string, ActiveTransfer>;
	transactionLogs: Map<string, TransactionLogEntryModel[]>;
	persistedTransactionLogs: PersistedTransactionLog[];
	auditIndex: Map<string, AuditRow>;
	transactionLogLoadError?: string | null;
	auditLoadError?: string | null;
	unsavedFiles?: Set<ControllerFile>;
	txLogger: {
		buildTransferInfo(transfer: ActiveTransfer): PersistedTransactionLog["transferInfo"];
		buildDetailedTransferSummary(
			transferId: string,
			transfer: ActiveTransfer,
			lastEventAt: number | null,
		): PersistedTransactionLog["summary"];
		getLastEventTimestamp(transferId: string): number | null;
	};
	readTransactionLog(request: { transferId?: string }): Promise<TransactionLogReadResult>;
}

export type TransactionLogReadResult =
	| {
		success: false;
		error: string;
		transferId?: undefined;
		events?: undefined;
		transferInfo?: undefined;
		summary?: undefined;
	}
	| {
		success: true;
		transferId: string;
		events: TransactionLogEntryModel[] | undefined;
		detailRetained?: boolean;
		detailUnreadable?: string;
		transferInfo: PersistedTransactionLog["transferInfo"] | Record<string, unknown> | null;
		summary: PersistedTransactionLog["summary"] | null;
	};

export async function getTransactionLogWithEvidence(
	host: Pick<TransactionLogReaderHost, "controller" | "c" | "readTransactionLog">,
	request: { transferId?: string },
) {
	const detail = await host.readTransactionLog(request);
	const summary = detail.summary;
	const validation = summary?.validation;
	if (!validation || typeof validation !== "object") return detail;
	const reference = validation.failureBlackBox;
	const instanceId = detail.transferInfo?.targetInstanceId;
	if (typeof reference?.file !== "string" || typeof reference.tick !== "number" || !Number.isInteger(reference.tick)
		|| !detail.transferId || typeof instanceId !== "number" || !Number.isInteger(instanceId)) return detail;
	const controller = host.c ?? host.controller;
	if (!controller) return detail;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const entityEvidence = await Promise.race([
			controller.sendTo({ instanceId }, new messages.ReadEntityEvidenceRequest(detail.transferId, reference.file, reference.tick)),
			new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Diagnostic request timed out")), 3000); }),
		]);
		return { ...detail, summary: { ...summary, validation: { ...validation, entityEvidence } } };
	} catch (error) {
		return { ...detail, summary: { ...summary, validation: { ...validation,
			entityEvidence: unavailableEvidence(reference.file, `Destination diagnostic is unavailable: ${getErrorMessage(error)}. Reopen this operation to retry.`),
		} } };
	} finally { if (timer) clearTimeout(timer); }
}

export async function readTransactionLog(
	host: Omit<TransactionLogReaderHost, "controller" | "c" | "readTransactionLog">,
	request: { transferId?: string },
): Promise<TransactionLogReadResult> {
	const { transferId } = request;
	const detailUnreadable = unreadableFile(host, "transferDetails");

	if (!transferId || transferId === "latest") {
		if (host.persistedTransactionLogs.length === 0) {
			return { success: false, error: detailUnreadable ?? "No transaction logs available" };
		}
		const latestLog = host.persistedTransactionLogs[host.persistedTransactionLogs.length - 1];
		return {
			success: true,
			transferId: latestLog.transferId,
			events: latestLog.events,
			transferInfo: latestLog.transferInfo,
			summary: latestLog.summary || null,
		};
	}

	const transfer = host.activeTransfers.get(transferId);
	const persistedLog = host.persistedTransactionLogs.find(log => log.transferId === transferId);
	if (host.transactionLogs.has(transferId) && (transfer || !persistedLog)) {
		const events = host.transactionLogs.get(transferId);

		return {
			success: true,
			transferId,
			events,
			transferInfo: transfer ? host.txLogger.buildTransferInfo(transfer) : null,
			summary: transfer
				? host.txLogger.buildDetailedTransferSummary(transferId, transfer, host.txLogger.getLastEventTimestamp(transferId))
				: null,
		};
	}

	if (persistedLog) {
		return {
			success: true,
			transferId: persistedLog.transferId,
			events: persistedLog.events,
			transferInfo: persistedLog.transferInfo,
			summary: persistedLog.summary || null,
		};
	}

	const auditRow = host.auditIndex.get(transferId);
	if (auditRow) {
		return {
			success: true,
			transferId,
			events: [],
			detailRetained: false,
			...(detailUnreadable ? { detailUnreadable } : {}),
			transferInfo: {
				transferId: auditRow.transferId,
				operationType: auditRow.operationType,
				exportId: auditRow.exportId,
				artifactSizeBytes: auditRow.artifactSizeBytes,
				platformName: auditRow.platformName,
				platformIndex: auditRow.platformIndex,
				sourceInstanceId: auditRow.sourceInstanceId,
				sourceInstanceName: auditRow.sourceInstanceName,
				targetInstanceId: auditRow.targetInstanceId,
				targetInstanceName: auditRow.targetInstanceName,
				status: auditRow.status,
				startedAt: auditRow.startedAt,
				completedAt: auditRow.completedAt,
				failedAt: auditRow.failedAt,
				error: auditRow.error,
				arrivalWarnings: auditRow.arrivalWarnings,
				restoreIssue: auditRow.restoreIssue,
			},
			summary: null,
		};
	}

	return { success: false, error: detailUnreadable ?? unreadableFile(host, "transferHistory") ?? `Transaction log not found for transfer: ${transferId}` };
}
