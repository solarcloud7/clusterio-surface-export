import { buildImportMetrics, getErrorMessage, parseCanonicalTransferId } from "../../helpers.js";
import type { PassengerManifestEntry, TransferValidationEvent, ValidationResult } from "../../messages.js";
import type { ActiveTransfer, IControllerPlugin, PendingTransferIntent } from "../common/controller-types.js";
import { FailureLog, stackOf } from "../common/failure-log.js";
import { watchDestination } from "../connections/chat-relay.js";
import { timed } from "../history/timing.js";
import { lineageCommitPlan } from "../lineage/lineage-registry.js";
import { fileProblemText, unreadableFile } from "../storage/controller-files.js";
import { activateDestinationHold, discardDestinationHold, verifyDestinationHold } from "./destination-gate.js";

export type ValidationOutcome = {
	sourceResolved: boolean;
	arrivalName?: string;
	current?: () => boolean;
	destinationHoldMissing?: boolean;
};

export interface ValidationServiceHost {
	updateTransfer(transfer: ActiveTransfer): void;
	pruneOldTransfers(): void;
	markPendingRollback(
		transferId: string,
		details?: { reason?: string; validation?: PendingTransferIntent["rollbackValidation"] },
	): Promise<boolean>;
	tryUnlockSource(transferId: string, transfer: ActiveTransfer): Promise<string | null>;
	broadcastTransferAbort(transfer: ActiveTransfer, reason: string): Promise<void>;
	handleValidationSuccess(transferId: string, transfer: ActiveTransfer): Promise<ValidationOutcome>;
	handleValidationFailure(transferId: string, transfer: ActiveTransfer, validation: ValidationResult | undefined): Promise<{ sourceResolved: boolean }>;
}

/**
 * Handles destination validation verdicts and the atomic commit gate:
 * verify destination hold -> precheck lineage -> delete source -> commit lineage -> activate destination.
 */
export class TransferValidationService {
	private readonly failures = new FailureLog();

	constructor(
		private readonly plugin: IControllerPlugin,
		private readonly messages: typeof import("../../messages.js"),
		private readonly host: ValidationServiceHost,
	) {}

	async handleTransferValidationMeasured(event: TransferValidationEvent) {
		const settled = this.plugin.activeTransfers.get(event.transferId);
		const openTransfersUnknown = unreadableFile(this.plugin, "openTransfers");
		if (settled && openTransfersUnknown && (settled.awaitingLateVerdict || settled.status === "awaiting_validation")) {
			// Without its saved entry a verdict can neither delete nor release. The destination keeps it, and the controller asks again after the repair.
			if (settled.error === openTransfersUnknown) return;
			settled.error = openTransfersUnknown;
			this.plugin.logger.warn(`Transfer ${event.transferId} waits with both platforms protected: ${openTransfersUnknown}`);
			this.host.updateTransfer(settled);
			return;
		}
		if (settled?.awaitingLateVerdict) {
			settled.awaitingLateVerdict = false;
			settled.status = "awaiting_validation";
		}
		if (settled && settled.status !== "awaiting_validation") {
			const verdict = event.success ? "SUCCESS" : "FAILURE";
			const priorStatus = settled.status;
			let disposition = "Record unchanged.";
			if (event.success && priorStatus === "failed") {
				settled.status = "cleanup_failed";
				settled.error = [settled.error, "late import SUCCESS after rollback: verify destination cleanup before retrying"]
					.filter(Boolean).join("; ");
				this.host.updateTransfer(settled);
				disposition = "Source rollback was already acknowledged. The destination may retain a copy; "
					+ "cleanup_failed prevents another import until its identity and cleanup are verified.";
			} else if (!event.success && priorStatus === "failed" && event.validation?.cleanup_failed) {
				settled.status = "cleanup_failed";
				settled.validationResult = event.validation;
				settled.error = [settled.error,
					`late FAILURE reported the destination discard itself failed (${String(event.validation.cleanup_error || "no reason given")}) — an orphan copy remains on the target; remove it before retrying`]
					.filter(Boolean).join("; ");
				this.host.updateTransfer(settled);
				disposition = "The destination's own discard FAILED — an orphan copy remains on the "
					+ "target; the transfer is re-marked cleanup_failed so retries are refused until it "
					+ "is removed.";
			}
			this.plugin.txLogger.logTransactionEvent(event.transferId, "validation_after_settle",
				`Late validation ${verdict} arrived after this transfer settled as '${priorStatus}' — `
				+ `no source delete, no rollback. ${disposition}`,
				{ lateVerdictSuccess: event.success, settledStatus: priorStatus, newStatus: settled.status, validation: event.validation ?? null });
			this.plugin.logger.warn(
				`Late validation ${verdict} for settled transfer ${event.transferId} `
				+ `(status=${priorStatus}${settled.status !== priorStatus ? ` → ${settled.status}` : ""}) — refused by the status guard`);
			await this.plugin.txLogger.persistTransactionLog(event.transferId);
			return;
		}

		const validationMs = this.plugin.txLogger.endPhase(event.transferId, "validation");
		const importMetrics = buildImportMetrics(event.metrics);

		this.plugin.txLogger.logTransactionEvent(event.transferId, "validation_received",
			`Validation: ${event.success ? "SUCCESS" : "FAILED"}`, {
				success: event.success, validation: event.validation, validationMs, importMetrics,
			});

		const transfer = this.plugin.activeTransfers.get(event.transferId);
		if (!transfer) {
			this.plugin.logger.warn(`Validation for unknown transfer: ${event.transferId}`);
			return;
		}
		delete transfer.jobObservation;

		if (importMetrics) transfer.importMetrics = importMetrics;
		transfer.validationResult = event.validation || null;
		transfer.failedStage = event.validation?.failedStage ?? null;

		if (transfer.validationTimeout) {
			clearTimeout(transfer.validationTimeout);
			transfer.validationTimeout = null;
		}

		try {
			const outcome: ValidationOutcome = event.success
				? await this.host.handleValidationSuccess(event.transferId, transfer)
				: await this.host.handleValidationFailure(event.transferId, transfer, event.validation);
			if (outcome.sourceResolved) {
				await this.plugin.removePendingTransfer(event.transferId, outcome.arrivalName, outcome.current);
			}
			this.host.pruneOldTransfers();
		} catch (err: unknown) {
			const errMsg = getErrorMessage(err);
			this.plugin.logger.error(`Error handling validation: ${stackOf(err)}`);
			transfer.status = "error";
			transfer.error = errMsg;
			this.host.updateTransfer(transfer);
		}
	}

	async handleValidationSuccess(transferId: string, transfer: ActiveTransfer): Promise<ValidationOutcome> {
		if (this.plugin.pendingTransfers?.get(transferId)?.rollbackPending) {
			this.plugin.logger.error(`Transfer ${transferId} was rejected; its source rollback, not the destination, decides its recovery`);
			return { sourceResolved: false };
		}
		this.plugin.txLogger.startPhase(transferId, "cleanup");
		const failed = async (error: string): Promise<ValidationOutcome> => {
			this.plugin.txLogger.endPhase(transferId, "cleanup");
			if (transfer.status === "cleanup_failed" && transfer.error === error) return { sourceResolved: false };
			transfer.status = "cleanup_failed";
			transfer.error = error;
			transfer.completedAt = Date.now();
			this.plugin.txLogger.logTransactionEvent(transferId, "cleanup_failed", error);
			this.host.updateTransfer(transfer);
			await this.plugin.txLogger.persistTransactionLog(transferId);
			return { sourceResolved: false };
		};
		const rollbackBeforeDelete = async (reason: string): Promise<ValidationOutcome> => {
			const sourceJobId = transfer.sourceExportId || parseCanonicalTransferId(transferId)?.sourceJobId;
			if (!sourceJobId) return failed(`${reason}; the source job identity is unavailable, so both copies remain protected`);
			const source = await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: transfer.sourceInstanceId },
				new this.messages.GetSourceTransferLockStateRequest({
					transferId: sourceJobId,
					platformIndex: transfer.platformIndex,
					platformName: transfer.platformName,
					forceName: transfer.forceName || "player",
				}),
			)) as { state?: string } | undefined;
			if (source?.state !== "pre_commit") {
				return failed(`${reason}; the source is not provably undeleted (${source?.state ?? "no state"}), so both copies remain protected`);
			}
			const discarded = await discardDestinationHold(this.plugin, this.messages, transfer.targetInstanceId, transferId);
			switch (discarded.kind) {
				case "discarded": break;
				case "refused": return failed(`${reason}; destination hold discard not confirmed: ${discarded.error}`);
				case "unavailable": return failed(`Transfer gate response unavailable: ${discarded.error}`);
				default: return discarded satisfies never;
			}
			this.plugin.txLogger.endPhase(transferId, "cleanup");
			this.plugin.txLogger.logTransactionEvent(transferId, "lineage_rollback", `${reason}. The destination hold was discarded before any source deletion.`, {});
			return this.host.handleValidationFailure(transferId, transfer, { itemCountMatch: true, fluidCountMatch: true, mismatchDetails: reason });
		};
		try {
			await this.plugin.persistPendingTransfers(transferId);
			const verified = await verifyDestinationHold(this.plugin, this.messages, transfer.targetInstanceId, transferId);
			switch (verified.kind) {
				case "verified": break;
				case "no_hold":
					if (transfer.awaitingLateVerdict) {
						this.plugin.txLogger.endPhase(transferId, "cleanup");
						return { sourceResolved: false, destinationHoldMissing: true };
					}
					return failed(`Destination hold not confirmed: ${verified.error}`);
				case "refused":
					if (transfer.awaitingLateVerdict) {
						this.plugin.txLogger.endPhase(transferId, "cleanup");
						return { sourceResolved: false };
					}
					return failed(`Destination hold not confirmed: ${verified.error}`);
				case "unavailable":
					if (transfer.awaitingLateVerdict) {
						this.plugin.txLogger.endPhase(transferId, "cleanup");
						transfer.jobObservation = { state: "unavailable", message: "Status unavailable", reason: verified.error };
						this.host.updateTransfer(transfer);
						return { sourceResolved: false };
					}
					return failed(`Transfer gate response unavailable: ${verified.error}`);
				default:
					return verified satisfies never;
			}
			transfer.awaitingLateVerdict = false;
			const intent = this.plugin.pendingTransfers?.get(transferId) ?? transfer;
			const plan = lineageCommitPlan(intent, verified);
			if (plan.kind === "refused") return rollbackBeforeDelete(plan.error);
			if (verified.localCopy) {
				return rollbackBeforeDelete("The destination already has another copy of this platform; resolve the quarantined copy first");
			}
			const commit = plan.kind === "lineage" ? {
				lineage: plan.lineage,
				transferId,
				sourceInstanceId: transfer.sourceInstanceId,
				targetInstanceId: transfer.targetInstanceId,
				fromGeneration: plan.fromGeneration,
				toGeneration: plan.toGeneration,
				platformName: transfer.platformName,
				forceName: transfer.forceName || "player",
			} : null;
			if (commit) {
				const refusal = unreadableFile(this.plugin, "platformHistories") ?? this.plugin.lineageRegistry.precheckTransfer(commit);
				if (refusal) return rollbackBeforeDelete(`Lineage registry refused this transfer: ${refusal}`);
			}

			const deleteResponse = await timed("Clusterio request round trip", "round-trip", () => this.plugin.controller.sendTo(
				{ instanceId: transfer.sourceInstanceId },
				new this.messages.DeleteSourcePlatformRequest({
					platformIndex: transfer.platformIndex,
					platformName: transfer.platformName,
					forceName: transfer.forceName,
					exportId: transfer.sourceExportId ?? transfer.exportId ?? null,
				}),
			));

			if (deleteResponse.success) {
				const replayed = (deleteResponse as { passengers?: unknown }).passengers;
				if (Array.isArray(replayed)) transfer.passengers = replayed as PassengerManifestEntry[];
				if (commit) {
					try { await this.plugin.lineageRegistry.commitTransfer(commit); }
					catch (error) {
						const what = `platform history of ${transferId}`;
						if (this.failures.isNew(what, error)) this.plugin.logger.error(`The ${what} was not saved: ${stackOf(error)}`);
						return failed(typeof (error as { code?: unknown }).code === "string"
							? `The original was deleted and the arrived ship still waits. ${fileProblemText("platformHistories", "unsaved")}`
							: `Source deleted; lineage registry not updated: ${getErrorMessage(error)}`);
					}
				}
				const current = watchDestination(this.plugin.controller, transfer.targetInstanceId);
				const activated = await activateDestinationHold(this.plugin, this.messages, transfer.targetInstanceId, transferId, transfer.passengers);
				switch (activated.kind) {
					case "activated": break;
					case "refused": return failed(`Source deleted; destination activation not confirmed: ${activated.error}`);
					case "unavailable": return failed(`Transfer gate response unavailable: ${activated.error}`);
					default: return activated satisfies never;
				}
				const cleanupMs = this.plugin.txLogger.endPhase(transferId, "cleanup");
				if (activated.warnings) this.plugin.txLogger.addArrivalWarnings(transfer, activated.warnings);
				transfer.status = "completed";
				transfer.timingPendingRecovery = false;
				transfer.awaitingLateVerdict = false;
				transfer.error = null;
				transfer.completedAt = Date.now();
				const durationMs = this.plugin.txLogger.getObservedDuration(transfer);
				this.plugin.txLogger.logTransactionEvent(transferId, "transfer_completed",
					"Transfer completed", {
						durationMs, cleanupMs,
						phases: this.plugin.txLogger.buildPhaseSummary(transfer),
					});
				this.host.updateTransfer(transfer);
				await this.plugin.txLogger.persistTransactionLog(transferId);
				await this.plugin.persistStorage();
				this.plugin.subscriptions.queueTreeBroadcast(transfer.forceName || "player");
				return { sourceResolved: true, arrivalName: activated.arrivalName, current };
			}
			return failed(`Source deletion not confirmed; destination remains held: ${deleteResponse.error}`);
		} catch (error) {
			if (transfer.awaitingLateVerdict) {
				this.plugin.txLogger.endPhase(transferId, "cleanup");
				transfer.jobObservation = { state: "unavailable", message: "Status unavailable", reason: getErrorMessage(error) };
				this.host.updateTransfer(transfer);
				return { sourceResolved: false };
			}
			// A lost reply cannot authorize destination activation or destructive rollback.
			return failed(`Transfer gate response unavailable: ${getErrorMessage(error)}`);
		}
	}

	async handleValidationFailure(transferId: string, transfer: ActiveTransfer, validation: ValidationResult | undefined) {
		const errorMsg = validation?.mismatchDetails || "Unknown error";
		const destinationCleanupError = validation?.cleanup_failed
			? String(validation.cleanup_error || "destination discard failed")
			: null;
		this.plugin.txLogger.logTransactionEvent(transferId, "validation_failed",
			`Validation failed: ${errorMsg}`, { validation });

		// Record the verdict before releasing the source. A crash before removing
		// the intent must resume a rollback even when the destination is offline.
		const rollbackValidation = validation
			? {
				itemCountMatch: validation.itemCountMatch,
				fluidCountMatch: validation.fluidCountMatch,
				failedStage: validation.failedStage,
				mismatchDetails: validation.mismatchDetails,
				cleanup_failed: validation.cleanup_failed,
				cleanup_error: validation.cleanup_error,
			}
			: undefined;
		await this.host.markPendingRollback(transferId, { validation: rollbackValidation });
		const rollbackError = await this.host.tryUnlockSource(transferId, transfer);
		if (!rollbackError && !destinationCleanupError) transfer.timingPendingRecovery = false;

		transfer.status = destinationCleanupError ? "cleanup_failed" : "failed";
		transfer.error = [errorMsg, rollbackError, destinationCleanupError].filter(Boolean).join("; ");
		await this.host.broadcastTransferAbort(transfer, transfer.error);
		transfer.completedAt = Date.now();
		this.plugin.txLogger.logTransactionEvent(transferId, "transfer_failed",
			"Transfer failed", {
				durationMs: this.plugin.txLogger.getObservedDuration(transfer),
				error: transfer.error,
				destinationCleanupError,
			});
		this.host.updateTransfer(transfer);
		await this.plugin.txLogger.persistTransactionLog(transferId);
		return { sourceResolved: !rollbackError };
	}
}
