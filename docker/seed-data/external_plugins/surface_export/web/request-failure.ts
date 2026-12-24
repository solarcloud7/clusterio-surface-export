import { ForbiddenError, ServerError } from "@clusterio/lib";

/** "controller": it had a problem of its own. "unanswered": the answer was lost. After both, the request may have been carried out. */
export type RequestFailure = "refused" | "controller" | "unanswered";

export function requestFailure(error: unknown): RequestFailure {
	if (error instanceof ForbiddenError) return "refused";
	return error instanceof ServerError ? "controller" : "unanswered";
}

export const CONTROLLER_PROBLEM = "The controller had a problem, and its log has the details.";
