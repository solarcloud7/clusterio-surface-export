import { hasUnresolvedPlatformOwnership } from "./operation-lifecycle.js";

export type PlatformSourceOfTruth = "plugin_history" | "save_game";

export type SourceRollback = "attempted" | "succeeded" | "failed" | "released";

export function lateDestinationCleanupFromEvents(
	events: readonly { eventType?: unknown; settledStatus?: unknown; newStatus?: unknown }[],
): true | undefined {
	return events.some(event => event.eventType === "validation_after_settle"
		&& event.settledStatus === "failed" && event.newStatus === "cleanup_failed") ? true : undefined;
}

export function sourceRollbackFromEvents(events: readonly { eventType?: unknown }[]): SourceRollback | undefined {
	for (let i = events.length - 1; i >= 0; i--) {
		switch (events[i].eventType) {
			case "rollback_attempt": return "attempted";
			case "rollback_success": return "succeeded";
			case "rollback_failed": return "failed";
			case "rollback_resolved": return "released";
		}
	}
	return undefined;
}

export interface RecoveryNotice {
	platformIndex: number;
	platformName: string;
	platformUid?: string | null;
	exportId?: string | null;
	status: "accepted" | "protected" | "quarantined";
	reason?: string | null;
	lineage?: string | null;
	generation?: number | null;
	holderInstanceId?: number | null;
	holderGeneration?: number | null;
}

export interface InstanceRecoveryStatus {
	mode?: PlatformSourceOfTruth;
	epoch: string;
	state: "reconciling" | "ready" | "blocked";
	/** Every ship that the controller has not confirmed stays locked, and the server repeats its startup check by itself. Never set together with "blocked". */
	waitingForController?: boolean;
	notices: RecoveryNotice[];
	quarantined?: number;
	error?: string;
}

export function recoveryMode(value: unknown): PlatformSourceOfTruth {
	if (value == null || value === "plugin_history") return "plugin_history";
	if (value === "save_game") return value;
	throw new Error("Platform source of truth must be plugin_history or save_game");
}

export function hasUnresolvedOwnership(instanceId: number, pending: Iterable<{ sourceInstanceId: number; targetInstanceId: number }>,
	active: Iterable<{ sourceInstanceId: number; targetInstanceId: number; status: string; timingPendingRecovery?: boolean }>) {
	const involves = (entry: { sourceInstanceId: number; targetInstanceId: number }) =>
		entry.sourceInstanceId === instanceId || entry.targetInstanceId === instanceId;
	return [...pending].some(involves) || [...active].some(entry => involves(entry)
		&& hasUnresolvedPlatformOwnership(entry));
}

export function protectedSourceIndexes(instanceId: number,
	pending: Iterable<{ sourceInstanceId: number; sourcePlatformIndex?: number }>,
	active: Iterable<{ sourceInstanceId: number; platformIndex?: number; status: string; timingPendingRecovery?: boolean }>) {
	const indexes = [...pending].filter(entry => entry.sourceInstanceId === instanceId).map(entry => entry.sourcePlatformIndex);
	for (const entry of active) {
		if (entry.sourceInstanceId === instanceId && hasUnresolvedPlatformOwnership(entry)) indexes.push(entry.platformIndex);
	}
	return [...new Set(indexes.map(index => Number.isInteger(index) && Number(index) >= 0 ? Number(index) : -1))];
}
