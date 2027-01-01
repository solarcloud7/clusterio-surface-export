import { summaryFromTransferInfo, mergeTransferSummary, getProp } from "./utils.js";
import type { JsonObject, LogDetail, LogEvent, PlatformTreeState, SurfaceExportState, TransferSummary } from "./view-models.js";

export function buildTreeStateFromSnapshot(
	source: { forceName?: unknown; hosts?: unknown; unassignedInstances?: unknown; fileProblems?: unknown; generatedAt?: unknown },
	revision: number,
): PlatformTreeState {
	return {
		forceName: String(source.forceName || "player"),
		hosts: (source.hosts || []) as PlatformTreeState["hosts"],
		unassignedInstances: (source.unassignedInstances || []) as PlatformTreeState["unassignedInstances"],
		fileProblems: (source.fileProblems || []) as PlatformTreeState["fileProblems"],
		revision,
		generatedAt: Number(source.generatedAt ?? Date.now()),
	};
}

export function mergeLoadedTransactionLog(
	state: Pick<SurfaceExportState, "logDetails" | "transferSummaries">,
	transferId: string,
	response: JsonObject,
	before: LogDetail | undefined,
	summaryBefore: TransferSummary | undefined,
): Pick<SurfaceExportState, "logDetails" | "transferSummaries"> {
	const existing = state.logDetails[transferId] || { events: [] };
	let transferInfo = getProp(response, "transferInfo", null) as JsonObject | null || existing.transferInfo || null;
	const responseEvents = getProp(response, "events", null);
	let events = Array.isArray(responseEvents) ? responseEvents as Array<LogEvent> : existing.events || [];
	let summary = getProp(response, "summary", null) as JsonObject | null || existing.summary || null;
	let detailRetained = getProp(response, "detailRetained", true) as boolean;
	let detailUnreadable = getProp(response, "detailUnreadable", undefined) as string | undefined;
	// A log push can arrive while the snapshot request is in flight. Preserve its evidence and outcome.
	if (existing !== before && existing.events?.length) {
		const latest = (entries: LogEvent[]) => Math.max(0, ...entries.map(entry => Number(entry.timestampMs) || 0));
		if (latest(existing.events) >= latest(events)) {
			transferInfo = existing.transferInfo || transferInfo;
			summary = existing.summary || summary;
			detailRetained = existing.detailRetained !== false;
			detailUnreadable = existing.detailUnreadable;
		}
		const identity = (entry: LogEvent) => JSON.stringify([entry.timestampMs, entry.eventType, entry.message]);
		const merged = new Map(events.map(entry => [identity(entry), entry]));
		for (const entry of existing.events) merged.set(identity(entry), entry);
		events = [...merged.values()].sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
	}
	const detail: LogDetail = {
		transferInfo,
		summary,
		events,
		detailRetained,
		detailUnreadable,
	};

	const transferSummary = summaryFromTransferInfo(transferInfo, events.length ? events[events.length - 1].timestampMs : null);
	const currentSummary = state.transferSummaries.find(entry => entry.transferId === transferId);
	if (transferSummary) {
		transferSummary.transferId = transferId;
		transferSummary.downloadable = currentSummary?.downloadable ?? false;
	}
	const latestSummaryTime = (entry?: TransferSummary | null) => Math.max(entry?.lastEventAt || 0, entry?.completedAt || 0, entry?.failedAt || 0, entry?.startedAt || 0);
	const keepPushedSummary = currentSummary !== summaryBefore
		&& latestSummaryTime(currentSummary) >= latestSummaryTime(transferSummary);

	return {
		logDetails: {
			...state.logDetails,
			[transferId]: detail,
		},
		transferSummaries: transferSummary && !keepPushedSummary
			? mergeTransferSummary(state.transferSummaries, transferSummary)
			: state.transferSummaries,
	};
}

export function mergeIncomingLogEvent(
	state: Pick<SurfaceExportState, "logDetails" | "transferSummaries">,
	event: JsonObject,
	revision: number,
): Partial<SurfaceExportState> | null {
	const transferId = String(event.transferId || "");
	if (!transferId) {
		return null;
	}

	const existing = state.logDetails[transferId] || { events: [] };
	if ((event.event as JsonObject)?.eventType === "timing_updated") {
		const timing = (event.event as JsonObject).timing;
		return {
			lastLogRevision: revision,
			logDetails: {
				...state.logDetails,
				[transferId]: { ...existing, summary: { ...existing.summary, timing } },
			},
		};
	}

	const events = [...existing.events];
	const incoming = (event.event || {}) as LogEvent;
	const lastEvent = events.length ? events[events.length - 1] : null;
	const isDuplicate = lastEvent
		&& lastEvent.timestampMs === incoming.timestampMs
		&& lastEvent.eventType === incoming.eventType
		&& lastEvent.message === incoming.message;
	if (!isDuplicate) {
		events.push(incoming);
	}

	const detail: LogDetail = {
		...existing,
		detailRetained: true,
		detailUnreadable: undefined,
		transferInfo: (event.transferInfo as JsonObject) || existing.transferInfo || null,
		summary: (event.summary as JsonObject) || existing.summary || null,
		events,
	};

	let transferSummary = null;
	if (event.transferInfo) {
		transferSummary = summaryFromTransferInfo(event.transferInfo as JsonObject, incoming.timestampMs || null);
		if (transferSummary) {
			transferSummary.transferId = transferId;
			transferSummary.downloadable = state.transferSummaries.find(entry => entry.transferId === transferId)?.downloadable ?? false;
		}
	}

	return {
		logDetails: {
			...state.logDetails,
			[transferId]: detail,
		},
		transferSummaries: transferSummary
			? mergeTransferSummary(state.transferSummaries, transferSummary)
			: state.transferSummaries,
		lastLogRevision: revision,
	};
}
