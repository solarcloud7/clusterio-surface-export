import { STORAGE_FILENAME } from "../helpers.js";

export type FileFailure = "unreadable" | "unsaved";

const CHECK_DISK = "Check the free space and the permissions of the controller's database directory.";

const FILES = {
	exports: {
		file: STORAGE_FILENAME, holds: "stored exports and snapshots",
		unreadable: "Older downloads and snapshots are not available, new ones are lost when the controller restarts, and no quarantined copy can be deleted. "
			+ "Repair the file, then restart the controller. If it cannot be repaired, move it away to start with an empty one.",
		unsaved: `New downloads and snapshots are lost when the controller restarts, and no quarantined copy can be deleted. ${CHECK_DISK}`,
	},
} satisfies Record<string, { file: string; holds: string } & Record<FileFailure, string>>;

export type ControllerFile = keyof typeof FILES;

/** For the page, for refusals and for clusterioctl. The full path and the raw error belong in the log. */
export function fileProblemText(name: ControllerFile, failure: FileFailure): string {
	const { file, holds, [failure]: whatNow } = FILES[name];
	return `The controller could not ${failure === "unreadable" ? "read" : "save"} ${file} (${holds}). ${whatNow}`;
}
