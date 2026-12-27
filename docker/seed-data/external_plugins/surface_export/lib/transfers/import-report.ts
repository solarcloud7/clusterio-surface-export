import type { ImportOperationCompleteEvent, TransferValidationEvent, ValidationResult } from "../../messages.js";

type Fields = Record<string, unknown>;

export type ImportReport =
	| { kind: "upload"; forceName: string; event: ConstructorParameters<typeof ImportOperationCompleteEvent>[0] }
	| { kind: "transfer"; hasVerdict: boolean; event: ConstructorParameters<typeof TransferValidationEvent>[0] };

const fields = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : null;
const text = (value: unknown) => typeof value === "string" && value ? value : null;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * Reads what the game says about a finished import. The game sends it once and keeps it for a while, so it
 * reaches the controller either by itself or as the answer to a status check. Both must give the same result.
 */
export function readImportReport(report: Fields, instanceId: number): ImportReport | null {
	const platformName = text(report.platform_name) ?? "Unknown";
	const validation = fields(report.validation) as Partial<ValidationResult> | null;
	const metrics = fields(report.metrics);

	const hasVerdict = Boolean(validation) && typeof report.success === "boolean";
	const sourceInstanceId = Number(report.source_instance_id);
	const hasSource = Number.isInteger(sourceInstanceId) && sourceInstanceId > 0;
	// The game checks a restored copy like a transfer. Its transfer has the name of the upload and no source, and always a verdict.
	const restoredCopy = !hasSource && hasVerdict && report.transfer_id === report.operation_id;

	if (report.transfer_id && !restoredCopy) {
		// Without its source it must not be read as an upload, which needs no verdict to count as completed.
		if (!hasSource) return null;
		const itemCountMatch = Boolean(validation?.itemCountMatch), fluidCountMatch = Boolean(validation?.fluidCountMatch);
		return {
			kind: "transfer",
			hasVerdict,
			event: {
				transferId: String(report.transfer_id).trim(), platformName, sourceInstanceId,
				success: report.success === true && itemCountMatch && fluidCountMatch && validation?.measurementAvailable !== false,
				validation: validation ? { ...validation, itemCountMatch, fluidCountMatch }
					: { itemCountMatch, fluidCountMatch, entityCount: count(report.entity_count) ?? undefined, mismatchDetails: "Validation payload not retrieved" },
				metrics: metrics ? {
					...Object.fromEntries(Object.entries(metrics).filter(([, value]) => count(value) !== null)),
					...(Array.isArray(metrics.phase_ticks) ? { phase_ticks: metrics.phase_ticks } : {}),
				} : undefined,
			},
		};
	}

	if (!report.operation_id) return null;
	// The game gives no verdict for a plain upload that went well.
	const success = report.success !== false;
	const failedStage = text(report.failed_stage);
	const cleanupFailed = report.cleanup_failed === true;
	// Only a game that keeps a restored ship on purpose compares it with its stored copy. "Leftover" would invite somebody to delete it.
	const error = success ? null : cleanupFailed && validation?.restoreReport
		? "The restored platform could not be prepared. It was kept, hidden and paused. Look at the server log." : [
		`Import failed${failedStage ? ` at ${failedStage}` : ""}: ${text(report.error) ?? "the destination refused the import"}`,
		cleanupFailed ? `destination discard FAILED — a leftover platform remains on instance ${instanceId}: `
			+ `${text(report.cleanup_error) ?? "delete_platform failed"}` : null,
	].filter(Boolean).join("; ");
	return {
		kind: "upload", forceName: text(report.force_name) ?? "player",
		event: { operationId: String(report.operation_id), platformName, instanceId, success, error, failedStage, cleanupFailed,
			durationTicks: count(report.duration_ticks), entityCount: count(report.entity_count), metrics,
			validation: validation as ValidationResult | null },
	};
}
