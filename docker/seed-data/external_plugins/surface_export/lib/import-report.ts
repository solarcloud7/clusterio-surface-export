import type { ImportOperationCompleteEvent, TransferValidationEvent, ValidationResult } from "../messages.js";

type Fields = Record<string, unknown>;

export type ImportReport =
	| { kind: "upload"; event: ConstructorParameters<typeof ImportOperationCompleteEvent>[0] }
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

	if (report.transfer_id) {
		const sourceInstanceId = Number(report.source_instance_id);
		// Without its source it must not be read as an upload, which needs no verdict to count as completed.
		if (!Number.isInteger(sourceInstanceId) || sourceInstanceId <= 0) return null;
		const itemCountMatch = Boolean(validation?.itemCountMatch), fluidCountMatch = Boolean(validation?.fluidCountMatch);
		return {
			kind: "transfer",
			hasVerdict: Boolean(validation) && typeof report.success === "boolean",
			event: {
				transferId: String(report.transfer_id).trim(), platformName, sourceInstanceId,
				success: report.success === true && itemCountMatch && fluidCountMatch && validation?.measurementAvailable !== false,
				validation: validation ? { ...validation, itemCountMatch, fluidCountMatch }
					: { itemCountMatch, fluidCountMatch, entityCount: count(report.entity_count) ?? undefined, mismatchDetails: "Validation payload not retrieved" },
				metrics: metrics ? {
					...Object.fromEntries(Object.entries(metrics).filter(([, value]) => count(value) !== null)),
					...(Array.isArray(metrics.phase_spans) ? { phase_spans: metrics.phase_spans } : {}),
				} : undefined,
			},
		};
	}

	if (!report.operation_id) return null;
	// The game gives no verdict for a plain upload that went well.
	const success = report.success !== false;
	const failedStage = text(report.failed_stage);
	const cleanupFailed = report.cleanup_failed === true;
	const destinationPreserved = report.destination_preserved === true;
	const error = success ? null : [
		`Import failed${failedStage ? ` at ${failedStage}` : ""}: ${text(report.error) ?? "the destination refused the import"}`,
		cleanupFailed ? `destination discard FAILED — a leftover platform remains on instance ${instanceId}: `
			+ `${text(report.cleanup_error) ?? "delete_platform failed"}` : null,
		destinationPreserved ? "destination platform was PRESERVED" : null,
	].filter(Boolean).join("; ");
	return {
		kind: "upload",
		event: { operationId: String(report.operation_id), platformName, instanceId, success, error, failedStage, cleanupFailed, destinationPreserved,
			durationTicks: count(report.duration_ticks), entityCount: count(report.entity_count), metrics,
			validation: validation as ValidationResult | null },
	};
}
