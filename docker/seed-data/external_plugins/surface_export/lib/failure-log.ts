import { getErrorMessage } from "../helpers.js";

/** For the log only: what failed and where in the code. */
export function stackOf(error: unknown): string {
	return error instanceof Error && error.stack ? error.stack : getErrorMessage(error);
}
