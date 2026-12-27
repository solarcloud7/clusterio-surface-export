import { getErrorMessage } from "../../helpers.js";

/** For the log only: what failed and where in the code. */
export function stackOf(error: unknown): string {
	if (!(error instanceof Error) || !error.stack) return getErrorMessage(error);
	// A full disk or a lost connection says all in its text. Only the errors of Node itself (ERR_...) are mistakes in the code.
	const code = (error as NodeJS.ErrnoException).code;
	return typeof code === "string" && !code.startsWith("ERR_") ? error.message : error.stack;
}

/** A failure that repeats is one line in the log until its reason changes or it works again. */
export class FailureLog {
	private readonly reasons = new Map<string | number, string>();

	isNew(what: string | number, error: unknown): boolean {
		// Each try writes to a new temporary file, and the error names it.
		const reason = getErrorMessage(error).replace(/\.[0-9a-f]{16}\.tmp/g, "");
		if (this.reasons.get(what) === reason) return false;
		this.reasons.set(what, reason);
		return true;
	}

	worked(what: string | number) { this.reasons.delete(what); }
}
