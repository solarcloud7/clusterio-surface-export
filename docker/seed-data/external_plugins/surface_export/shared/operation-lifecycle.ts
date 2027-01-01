export const OPERATION_STATUSES = [
	"queued",
	"preparing",
	"transporting",
	"in_progress",
	"awaiting_validation",
	"awaiting_completion",
	"completed",
	"failed",
	"cleanup_failed",
	"error",
	"unknown",
] as const;

export type OperationStatus = typeof OPERATION_STATUSES[number];

const OPERATION_STATUS_SET: ReadonlySet<string> = new Set(OPERATION_STATUSES);

export function isOperationStatus(value: unknown): value is OperationStatus {
	return typeof value === "string" && OPERATION_STATUS_SET.has(value);
}

type OperationState = { status: string; timingPendingRecovery?: boolean | null };

export function isSourceJobPending(status: string): boolean {
	return status === "in_progress" || status === "preparing";
}

export function isDestinationJobPending(status: string): boolean {
	return status === "awaiting_validation" || status === "awaiting_completion";
}

export function isJobObservationPending(status: string): boolean {
	return isSourceJobPending(status) || isDestinationJobPending(status);
}

export function hasFailed(status?: string | null): boolean {
	return status === "failed" || status === "error" || status === "cleanup_failed";
}

export function hasRecordedOutcome(status?: string | null): boolean {
	return status === "completed" || hasFailed(status);
}

/** Nothing more will happen by itself. An upload that was closed as unknown is over, but has no outcome, so a late result still counts. */
export function isOperationOver(status?: string | null): boolean {
	return hasRecordedOutcome(status) || status === "unknown";
}

export function isAdmissionSettled(operation: OperationState): boolean {
	return hasRecordedOutcome(operation.status) && !operation.timingPendingRecovery;
}

export function hasUnresolvedPlatformOwnership(operation: OperationState): boolean {
	return operation.status !== "queued" && (Boolean(operation.timingPendingRecovery)
		|| !hasRecordedOutcome(operation.status) || operation.status === "cleanup_failed");
}
