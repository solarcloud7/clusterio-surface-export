export const DESTINATION_GATE_FAILURE_CODES = [
	"no_hold",
	"hold_invalid",
	"released_invalid",
	"evacuation_failed",
	"delete_refused",
	"unavailable",
] as const;

export type DestinationGateFailureCode = (typeof DESTINATION_GATE_FAILURE_CODES)[number];

export function isDestinationGateFailureCode(value: unknown): value is DestinationGateFailureCode {
	return typeof value === "string" && (DESTINATION_GATE_FAILURE_CODES as readonly string[]).includes(value);
}
