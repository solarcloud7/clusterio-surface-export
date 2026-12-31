import { getErrorMessage } from "../../helpers.js";
import type { ArrivalWarning, PassengerManifestEntry } from "../../shared/dto.js";
import { timed } from "../history/timing.js";
import type { IControllerPlugin } from "../common/controller-types.js";

export type VerifyGateOutcome =
	| { kind: "verified"; lineage?: string; generation?: number; localCopy: boolean }
	| { kind: "no_hold"; error: string }
	| { kind: "refused"; error: string }
	| { kind: "unavailable"; error: string };

export type ActivateGateOutcome =
	| { kind: "activated"; arrivalName?: string; warnings?: ArrivalWarning[] }
	| { kind: "refused"; error: string }
	| { kind: "unavailable"; error: string };

export type DiscardGateOutcome =
	| { kind: "discarded" }
	| { kind: "refused"; error: string }
	| { kind: "unavailable"; error: string };

type GateHost = Pick<IControllerPlugin, "controller">;
type GateMessages = Pick<typeof import("../../messages.js"), "DestinationTransferGateRequest">;

function sendGate(
	host: GateHost,
	messages: GateMessages,
	targetInstanceId: number,
	transferId: string,
	action: "verify" | "go_live" | "discard",
	passengers?: PassengerManifestEntry[],
) {
	return timed("Destination transfer gate round trip", "round-trip", () =>
		host.controller.sendTo(
			{ instanceId: targetInstanceId },
			new messages.DestinationTransferGateRequest({ transferId, action, passengers }),
		));
}

export async function verifyDestinationHold(
	host: GateHost,
	messages: GateMessages,
	targetInstanceId: number,
	transferId: string,
): Promise<VerifyGateOutcome> {
	try {
		const reply = await sendGate(host, messages, targetInstanceId, transferId, "verify");
		if (reply.success) {
			return {
				kind: "verified",
				lineage: reply.lineage,
				generation: reply.generation,
				localCopy: reply.localCopy === true,
			};
		}
		const error = reply.error || "Destination hold verification failed";
		// Prefer structured code from current Lua; retain exact legacy message match for older servers.
		if (reply.code === "no_hold" || error === `No destination hold for transfer_id ${transferId}`) {
			return { kind: "no_hold", error };
		}
		return { kind: "refused", error };
	} catch (error) {
		return { kind: "unavailable", error: getErrorMessage(error) };
	}
}

export async function activateDestinationHold(
	host: GateHost,
	messages: GateMessages,
	targetInstanceId: number,
	transferId: string,
	passengers?: PassengerManifestEntry[],
): Promise<ActivateGateOutcome> {
	try {
		const reply = await sendGate(host, messages, targetInstanceId, transferId, "go_live", passengers);
		if (reply.success) {
			return { kind: "activated", arrivalName: reply.arrivalName, warnings: reply.warnings };
		}
		return { kind: "refused", error: reply.error || "Destination activation refused" };
	} catch (error) {
		return { kind: "unavailable", error: getErrorMessage(error) };
	}
}

export async function discardDestinationHold(
	host: GateHost,
	messages: GateMessages,
	targetInstanceId: number,
	transferId: string,
): Promise<DiscardGateOutcome> {
	try {
		const reply = await sendGate(host, messages, targetInstanceId, transferId, "discard");
		if (reply.success) return { kind: "discarded" };
		return { kind: "refused", error: reply.error || "Destination hold discard refused" };
	} catch (error) {
		return { kind: "unavailable", error: getErrorMessage(error) };
	}
}
