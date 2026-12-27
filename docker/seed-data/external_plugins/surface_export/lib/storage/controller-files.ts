import { STORAGE_FILENAME } from "../../helpers.js";
import type { FileProblemModel } from "../../shared/dto.js";
import { LINEAGE_REGISTRY_FILENAME } from "../lineage/lineage-registry.js";

/** "incomplete": single lines could not be read, the rest is in use. */
export type FileFailure = "unreadable" | "unsaved" | "incomplete";

const CHECK_DISK = "Check the free space and the permissions of the controller's database directory";
const REPAIR = "Repair the file or restore it from a backup, then restart the controller.";
const BLOCKS_SERVERS = "a server that starts now keeps its platforms locked";

const FILES = {
	exports: {
		file: STORAGE_FILENAME, holds: "stored exports and snapshots",
		unreadable: "Older downloads and snapshots are not available, new ones are lost when the controller restarts, and no quarantined copy can be deleted. "
			+ `${REPAIR} If neither is possible, move it away to start with an empty one.`,
		unsaved: `New downloads and snapshots are lost when the controller restarts, and no quarantined copy can be deleted. ${CHECK_DISK}.`,
	},
	transferDetails: {
		file: "surface_export_transaction_logs.json", holds: "the details of transfers, exports and imports",
		unreadable: `Earlier details cannot be shown, new ones are lost when the controller restarts, and ${BLOCKS_SERVERS}. `
			+ `${REPAIR} If neither is possible, move it away to start with an empty one.`,
		unsaved: `New details are lost when the controller restarts. ${CHECK_DISK}.`,
	},
	transferHistory: {
		file: "surface_export_transaction_audit.jsonl", holds: "the list of all transfers, together with its numbered older files",
		unreadable: `Earlier transfers can be missing from the list, new ones are not added to it, and ${BLOCKS_SERVERS}. `
			+ `${REPAIR} If neither is possible, move it away: the list then shows only the transfers that still have details.`,
		unsaved: `New transfers disappear from the list when their details expire. ${CHECK_DISK}.`,
		incomplete: "The transfers on the damaged lines are missing from the list. The controller's log names the lines. Repair or remove them, then restart the controller.",
	},
	openTransfers: {
		file: "surface_export_pending_transfers.json", holds: "the transfers that are not finished",
		unreadable: `No transfer can start, unfinished transfers wait with their platforms protected, and ${BLOCKS_SERVERS}. `
			+ `${REPAIR} Do not delete it: only this file says which server owns those platforms.`,
		unsaved: `The original of a transferred platform is not deleted until its transfer is saved. ${CHECK_DISK}.`,
	},
	transferQueue: {
		file: "surface_export_transfer_queue.json", holds: "the waiting transfers and the exports that were already sent",
		unreadable: `No transfer can start, and ${BLOCKS_SERVERS}. ${REPAIR}`,
		unsaved: `No transfer can start until it can be saved. ${CHECK_DISK}. The controller tries again within half a minute. `
			+ "If no transfer starts after that, restart the controller.",
	},
	platformHistories: {
		file: LINEAGE_REGISTRY_FILENAME, holds: "which server has the current copy of each platform",
		unreadable: `No transfer can start, no quarantined copy can be resolved, and ${BLOCKS_SERVERS}. `
			+ `${REPAIR} Do not replace it with an empty one: the controller would forget where the platforms are.`,
		unsaved: `No transfer can finish, no quarantined copy can be resolved, and ${BLOCKS_SERVERS}. ${CHECK_DISK}.`,
	},
	playerLocations: {
		file: "surface_export_player_locations.json", holds: "the server on which each player was last",
		unreadable: "After each start of the controller, the first change of server of a player is not announced in the game. "
			+ `${REPAIR} If neither is possible, move it away to start with an empty one.`,
		unsaved: `After the next start of the controller, the first announcement for a player can be missing or wrong. ${CHECK_DISK}.`,
	},
} satisfies Record<string, { file: string; holds: string; unreadable: string; unsaved: string; incomplete?: string }>;

export type ControllerFile = keyof typeof FILES;

/** What the controller knows about its files. Test doubles and the parts of the plugin carry only some of it. */
export interface ControllerFileState {
	storageLoadError?: string | null;
	consecutiveStorageWriteFailures?: number;
	transactionLogLoadError?: string | null;
	auditLoadError?: string | null;
	auditSkippedLines?: number;
	pendingTransfersLoadError?: string | null;
	orchestrator?: { requestQueue: { admissionError?: string } };
	lineageRegistry?: { loadError: string | null };
	playerTravel?: { loadError: string | null };
	unsavedFiles?: Set<ControllerFile>;
	subscriptions?: { queueTreeBroadcast?(forceName?: string): void };
	lastTreeForceName?: string;
}

export const controllerFileName = (name: ControllerFile): string => FILES[name].file;

function fileProblem(name: ControllerFile, failure: FileFailure): FileProblemModel {
	const entry: { file: string; holds: string } & Partial<Record<FileFailure, string>> = FILES[name];
	const could = { unreadable: "read", unsaved: "save", incomplete: "read every line of" }[failure];
	return { file: entry.file, title: `The controller could not ${could} ${entry.file}`, description: `It holds ${entry.holds}. ${entry[failure]}`,
		...(name === "transferQueue" && { stopsQueue: true }) };
}

/** For the page, for refusals and for clusterioctl. The full path and the raw error belong in the log. */
export function fileProblemText(name: ControllerFile, failure: FileFailure): string {
	const { title, description } = fileProblem(name, failure);
	return `${title}. ${description}`;
}

function loadError(state: ControllerFileState, name: ControllerFile): string | null | undefined {
	switch (name) {
		case "exports": return state.storageLoadError;
		case "transferDetails": return state.transactionLogLoadError;
		case "transferHistory": return state.auditLoadError;
		case "openTransfers": return state.pendingTransfersLoadError;
		case "transferQueue": return state.orchestrator?.requestQueue.admissionError;
		case "platformHistories": return state.lineageRegistry?.loadError;
		case "playerLocations": return state.playerTravel?.loadError;
	}
}

function failureOf(state: ControllerFileState, name: ControllerFile): FileFailure | null {
	const unsaved = name === "exports" ? Boolean(state.consecutiveStorageWriteFailures) : Boolean(state.unsavedFiles?.has(name));
	// The queue also closes after a failed write. It was read before, so the write is the cause.
	if (loadError(state, name) && !(name === "transferQueue" && unsaved)) return "unreadable";
	if (unsaved) return "unsaved";
	return name === "transferHistory" && state.auditSkippedLines ? "incomplete" : null;
}

export function fileProblems(state: ControllerFileState): FileProblemModel[] {
	return (Object.keys(FILES) as ControllerFile[]).flatMap(name => {
		const failure = failureOf(state, name);
		return failure ? [fileProblem(name, failure)] : [];
	});
}

/** While this is not null, something that is missing in memory is unknown, not absent. */
export function unreadableFile(state: ControllerFileState, name: ControllerFile): string | null {
	return loadError(state, name) ? fileProblemText(name, "unreadable") : null;
}

const NEEDED_AT_SERVER_START: ControllerFile[] = ["openTransfers", "transferDetails", "transferHistory", "transferQueue", "platformHistories"];

export function serverStartRefusal(state: ControllerFileState): string | null {
	const causes = NEEDED_AT_SERVER_START.filter(name => loadError(state, name)).map(name => fileProblemText(name, failureOf(state, name)!));
	return causes.length ? `The startup check of this server is unavailable. ${causes.join(" ")} After that, restart this server if it stays blocked.` : null;
}

/** Runs one write of the file and shows or clears its notice on the page. */
export async function reportSave<T>(state: ControllerFileState, name: ControllerFile, write: () => Promise<T>): Promise<T> {
	let failed = true;
	try {
		const result = await write();
		failed = false;
		return result;
	} finally {
		const unsaved = state.unsavedFiles ??= new Set();
		if (unsaved.has(name) !== failed) {
			if (failed) unsaved.add(name);
			else unsaved.delete(name);
			state.subscriptions?.queueTreeBroadcast?.(state.lastTreeForceName || "player");
		}
	}
}
