import type { JsonObject, LogDetail, TransferSummary } from "../view-models.js";
import type { EntityEvidence } from "../../shared/entity-evidence.js";
import { restoreIssue } from "../../shared/dto.js";
import { buildDetailedLogSummary, buildExpectedActualRows } from "../utils.js";
import { sourceRollbackFromEvents } from "../../shared/recovery.js";
import { hasFailed, isOperationOver as terminal, isOperationStatus, type OperationStatus } from "../../shared/operation-lifecycle.js";
export { terminal };

export function record(value: unknown): JsonObject {
	return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}
export function countMap(value: unknown): Record<string, number> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const entries = Object.entries(value);
	return entries.every(([, n]) => typeof n === "number" && Number.isFinite(n) && n >= 0)
		? Object.fromEntries(entries) as Record<string, number> : null;
}
type Outcome = Pick<TransferSummary, "status" | "arrivalWarnings" | "restoreIssue">;
export function completionWarning(row: Outcome) {
	if (row.status !== "completed") return;
	if (row.restoreIssue === "differences") return "Completed with differences";
	if (row.restoreIssue === "incomplete") return "Completed with an incomplete comparison";
	if (row.arrivalWarnings?.length) return "Completed with a warning";
}
// Completion describes the operation, attention describes the evidence. A row can qualify for both.
export function matchesOutcome(row: Outcome, filter: string) {
	if (filter === "all") return true;
	if (row.status === "completed") return filter === "completed" || (filter === "attention" && !!completionWarning(row));
	return filter === (hasFailed(row.status) || row.status === "unknown" ? "attention" : "active");
}
const STATUS_LABELS: Record<OperationStatus, string> = {
	queued: "Queued",
	preparing: "Preparing export",
	completed: "Completed",
	failed: "Failed",
	error: "Error",
	cleanup_failed: "Cleanup needs attention",
	transporting: "In transit",
	awaiting_validation: "Validating",
	awaiting_completion: "Finishing",
	in_progress: "In progress",
	unknown: "Result unknown",
};

export const statusLabel = (row: Outcome) => completionWarning(row)
	?? (isOperationStatus(row.status) ? STATUS_LABELS[row.status] : (row.status || "Unknown"));

export function route(row: TransferSummary): string {
	const instance = (name?: string | null, id?: number) => name || (id != null && id >= 0 ? `Instance ${id}` : "Unknown instance");
	if (row.operationType === "import") return `${row.transferId.startsWith("restore:") ? "Stored snapshot" : "Imported file"} → ${instance(row.targetInstanceName, row.targetInstanceId)}`;
	if (row.operationType === "export") return `${instance(row.sourceInstanceName, row.sourceInstanceId)} → Stored export`;
	return `${instance(row.sourceInstanceName, row.sourceInstanceId)} → ${instance(row.targetInstanceName, row.targetInstanceId)}`;
}
export function duration(row: TransferSummary, now: number): number | null {
	if (row.observedDurationMs !== undefined) {
		const ms = row.observedDurationMs;
		return ms !== null && Number.isFinite(ms) && ms >= 0 ? ms : null;
	}
	const end = row.completedAt ?? row.failedAt ?? (terminal(row.status) ? row.lastEventAt : now);
	return row.startedAt != null && end != null ? Math.max(0, end - row.startedAt) : null;
}

export function evidence(row: TransferSummary, detail?: LogDetail) {
	const retained = detail?.detailRetained !== false;
	const summary = detail && retained ? buildDetailedLogSummary(detail as unknown as JsonObject) : null;
	const validation = record(summary?.validation);
	const rawSummary = record(detail?.summary);
	const created = detail?.events.find(event => event.eventType === "transfer_created");
	const source = record(rawSummary.sourceVerification ?? created?.sourceVerification);
	const status = row.status || String(summary?.status || "unknown");
	const operation = row.operationType || summary?.operationType || "transfer";
	const audit = (kind: "Item" | "Fluid") => {
		const expected = countMap(validation[`expected${kind}Counts`] ?? source[kind === "Item" ? "itemCounts" : "fluidCounts"]);
		const actual = validation.measurementAvailable === false ? null : countMap(validation[`actual${kind}Counts`]);
		const verdict = retained ? validation[kind === "Item" ? "itemCountMatch" : "fluidCountMatch"] : undefined;
		const state = operation === "export" ? "not-applicable" : validation.measurementAvailable === false ? "unavailable"
			: verdict === false ? "mismatch" : verdict === true ? "passed"
			: !terminal(status) ? "pending" : "unavailable";
		const rows = expected && actual ? buildExpectedActualRows(expected, actual) : [];
		return { expected, actual, rows, state,
			available: expected !== null && actual !== null && retained,
			expectedTotal: expected ? Object.values(expected).reduce((a, b) => a + b, 0) : null,
			actualTotal: actual ? Object.values(actual).reduce((a, b) => a + b, 0) : null,
			types: expected && actual ? new Set([...Object.keys(expected), ...Object.keys(actual)]).size : null,
		};
	};
	const items = audit("Item"), fluids = audit("Fluid");
	const placement = retained ? record(summary?.import) : {};
	const measuredCount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
	const entityTypes = retained ? countMap(validation.entityTypeBreakdown) : null;
	const structuralStage = ["belts", "entities"].includes(String(validation.failedStage));
	const entityFailure = structuralStage || Number(placement.entities_failed) > 0
		|| Number(record(validation.failedEntityLosses).entity_count) > 0;
	const entities = {
		diagnostic: retained ? validation.entityEvidence as EntityEvidence | undefined : undefined,
		// Cargo validation success is not an entity-state verdict. A census alone cannot pass this audit.
		state: operation === "export" ? "not-applicable" : entityFailure ? "mismatch"
			: !terminal(status) ? "pending" : entityTypes ? "partial" : "unavailable",
		failure: entityFailure ? String(validation.mismatchDetails || "Entity placement failures were recorded.") : null,
		failedStage: entityFailure ? String(validation.failedStage || "entities") : null,
		types: entityTypes,
		census: measuredCount(validation.entityCount),
		payload: measuredCount(validation.reportedEntityCount),
		created: measuredCount(placement.entities_created),
		failed: measuredCount(placement.entities_failed),
		skipped: measuredCount(placement.entities_skipped),
	};
	const events = retained ? detail?.events || [] : [];
	const recovery = row.sourceRollback ?? detail?.transferInfo?.sourceRollback ?? sourceRollbackFromEvents(events);
	const recoveryText = recovery === "succeeded" ? "Rollback succeeded"
		: recovery === "failed" ? "Rollback failed — attention required"
			: recovery === "released" ? "Source released after a refused rollback"
				: recovery === "attempted" ? "Rollback attempted; outcome not recorded" : null;
	const verified = validation.success === true && items.state === "passed" && fluids.state === "passed";
	const auditFailed = validation.success === false || items.state === "mismatch" || fluids.state === "mismatch";
	// A restored platform is kept although it differs, because its stored copy can be the last one.
	const recorded = { status, arrivalWarnings: row.arrivalWarnings, restoreIssue: row.restoreIssue ?? restoreIssue(validation.restoreReport) };
	const warning = completionWarning(recorded);
	const keptWithDifferences = status === "completed" && recorded.restoreIssue === "differences";
	const checked = operation !== "import" ? "Arrived and verified against recorded cargo checks"
		: validation.restoreReport ? "Imported and verified against the recorded checks" : "Imported. Item and fluid counts matched";
	const outcome = status === "cleanup_failed" ? "Cleanup needs attention"
		: hasFailed(status) ? `Failed${recoveryText ? `; ${recoveryText.toLowerCase()}` : "; recovery not confirmed"}`
			: status === "completed" ? operation === "export" ? "Export stored"
				: auditFailed && !keptWithDifferences ? "Completed; audit reported a failure"
					: warning ?? (verified ? checked : "Completed; audit evidence unavailable")
				: statusLabel(recorded);
	const tone = hasFailed(status) || (status === "completed" && validation.success === false)
		|| (!keptWithDifferences && (items.state === "mismatch" || fluids.state === "mismatch")) ? "error"
		: warning ? "warning" : status === "completed" && (verified || operation === "export") ? "success" : "info";
	const reconciliation = record(validation.fluidReconciliation);
	const aggregates = record(reconciliation.highTempAggregates ?? validation.highTempAggregates);
	// Display the recorded reconciliation verdict, never infer it from a similar total.
	const measured = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
	const fluidRows = Object.entries(aggregates).map(([name, value]) => {
		const aggregate = record(value), expected = measured(aggregate.expectedEnergy), actual = measured(aggregate.actualEnergy);
		return { key: `thermal:${name}`, name, expected, actual, delta: expected !== null && actual !== null ? actual - expected : null,
			tempDisplay: "Recorded high-temperature aggregate", isThermalSummary: true,
			status: aggregate.reconciled === true ? "Reconciled" : aggregate.reconciled === false ? "Not reconciled" : "Verdict unavailable",
			reconciled: aggregate.reconciled === true, category: "Thermal" };
	});
	return { summary, validation, retained, status, operation, items, fluids, entities, fluidRows, outcome, tone, recoveryText,
		isTest: validation.testForcedFailure === true,
		reconciled: Object.values(aggregates).some(value => record(value).reconciled === true),
	};
}
export type Evidence = ReturnType<typeof evidence>;
export type Audit = Evidence["items"];

export function diagnosticReport(row: TransferSummary, detail?: LogDetail) {
	return { schemaVersion: 1, exportedAt: new Date().toISOString(), transferId: row.transferId,
		detailRetention: !detail ? "unavailable" : detail.detailUnreadable ? "unreadable" : detail.detailRetained === false ? "summary-only" : "retained",
		operation: row, transferInfo: detail?.transferInfo ?? null, summary: detail?.summary ?? null, events: detail?.events ?? [] };
}
export function downloadJson(value: unknown, filename: string) {
	const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
	const link = document.createElement("a");
	link.href = url; link.download = filename; document.body.appendChild(link); link.click(); link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
