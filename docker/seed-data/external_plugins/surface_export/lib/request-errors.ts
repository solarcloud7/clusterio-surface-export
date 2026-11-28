import { ConflictError, NotFoundError, UnavailableError } from "@clusterio/lib";

const UNAVAILABLE_MESSAGES = ["Host containing instance is not connected", "Instance is not running."];
const UNAVAILABLE_PATTERNS = [
	/^Instance \d+ does not exist$/,
	/^Instance \d+ is not assigned a host$/,
	/^Assigned host for instance \d+ is offline$/,
];

export function isInstanceRouteRejection(error: unknown): boolean {
	if (error instanceof UnavailableError) {
		return UNAVAILABLE_MESSAGES.includes(error.message) || UNAVAILABLE_PATTERNS.some(pattern => pattern.test(error.message));
	}
	if (error instanceof ConflictError) return error.message === "Instance is not assigned to a host";
	if (error instanceof NotFoundError) return /^Instance with ID \d+ does not exist$/.test(error.message);
	return false;
}