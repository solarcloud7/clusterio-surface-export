import { message } from "antd";
import { ForbiddenError, ServerError } from "@clusterio/lib";
import { getErrorMessage } from "./utils.js";

/** "controller": it had a problem of its own. "unanswered": the answer was lost. After both, the request may have been carried out. */
export type RequestFailure = "refused" | "controller" | "unanswered";

export function requestFailure(error: unknown): RequestFailure {
	if (error instanceof ForbiddenError) return "refused";
	return error instanceof ServerError ? "controller" : "unanswered";
}

export const CONTROLLER_PROBLEM = "The controller had a problem, and its log has the details.";

/** The controller did not answer the request with a result. `nextStep` is right for a request that may have been carried out. */
export function sayWhyThereIsNoAnswer(label: string, error: unknown, nextStep: string) {
	const failure = requestFailure(error);
	if (failure === "refused") message.error(`${label}: refused. ${getErrorMessage(error)}`, 10);
	else if (failure === "controller") message.warning(`${label}: not finished. ${CONTROLLER_PROBLEM} ${nextStep}`, 10);
	else message.warning(`${label}: no reply (${getErrorMessage(error, "no reply")}). ${nextStep}`, 10);
}
