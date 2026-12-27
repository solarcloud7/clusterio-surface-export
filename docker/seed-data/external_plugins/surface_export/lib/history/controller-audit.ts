import { enqueueWrite, writeOutputFile } from "../storage/persist-queue.js";
import {
	appendAuditRow, buildAuditRow, foldAuditRows, countRevisions, isQueueRetirement, loadAuditLedger, retiredQueueMarkers,
} from "./audit-ledger.js";
import type { AuditRow } from "./audit-ledger.js";
import { reportSave, type ControllerFileState } from "../storage/controller-files.js";
import { getErrorMessage } from "../../helpers.js";
import type { IControllerPlugin } from "../common/controller-types.js";

type ControllerAuditState = Pick<IControllerPlugin,
	"logger" | "auditLedgerPath" | "auditIndex" | "auditRevisions" | "persistedTransactionLogs"> & ControllerFileState & { auditLoadError: string | null };

async function append(state: ControllerAuditState, row: AuditRow) {
	if (state.auditLoadError) throw new Error("the startup load failed, so the file is being preserved as-is");
	await reportSave(state, "transferHistory", () => appendAuditRow(state.auditLedgerPath, row));
}

export async function loadControllerAudit(state: ControllerAuditState) {
	let retired = new Set<string>();
	try {
		let { rows, skipped } = await loadAuditLedger(state.auditLedgerPath).catch((err: unknown) => {
			state.auditLoadError = getErrorMessage(err);
			throw err;
		});
		if (!rows.length && skipped.length) {
			// Without this a file full of zeros would count as an empty one, and the migration below would replace it.
			state.auditLoadError = `none of its ${skipped.length} line(s) can be read, first line: ${skipped[0].reason}`;
			throw new Error(state.auditLoadError);
		}
		state.auditSkippedLines = skipped.length;
		if (!rows.length && state.persistedTransactionLogs.length) {
			rows = await migrateControllerAudit(state);
		}
		for (const drop of skipped) {
			state.logger.warn(
				`Audit ledger: skipped unreadable line ${drop.lineNumber} at byte ${drop.byteOffset} `
				+ `(${drop.reason}). Every other row was loaded.`,
			);
		}
		retired = retiredQueueMarkers(rows);
		state.auditIndex = foldAuditRows(rows, retired);
		state.auditRevisions = countRevisions(rows, retired);
		state.logger.info(
			`Audit ledger: ${state.auditIndex.size} transfer(s) from ${rows.length} row(s)`
			+ (skipped.length ? `, ${skipped.length} unreadable line(s) skipped` : ""),
		);
	} catch (err: unknown) {
		state.auditIndex = new Map();
		state.auditRevisions = new Map();
		state.logger.error(state.auditLoadError
			? `Audit ledger ${state.auditLedgerPath} is unreadable: ${state.auditLoadError}. Instances that start now stay blocked. `
				+ "Repair the file and restart the controller, then those instances."
			: `Audit ledger ${state.auditLedgerPath} could not be written: ${getErrorMessage(err)}. `
				+ "The transfer list shows only the retained details until this is fixed and the controller restarts.");
	}
	// Ledgers written before markers were retired at the handoff: the retained canonical record
	// names its marker. Recorded in the ledger once, so it holds after that record ages out.
	for (const entry of state.persistedTransactionLogs) {
		const marker = entry.transferInfo?.queuedRequestId;
		if (marker && isQueueRetirement(marker, entry.transferId)) {
			retired.add(marker);
			await retireQueueAuditRow(state, marker, entry.transferId);
		}
	}
	// A failed detail write can leave an older checkpoint on disk even after the queue has drained.
	// Do this before recovery uses those details to reserve the source and destination again.
	state.persistedTransactionLogs = state.persistedTransactionLogs.filter(entry => !retired.has(entry.transferId));
}

/**
 * A queued transfer is recorded under a request:<uuid> marker until its source job gives it a
 * canonical ID. From then on the canonical ID owns every record, and the marker must not be
 * listed as a second transfer in progress. Never throws: the transfer does not depend on it.
 */
export async function retireQueueAuditRow(state: ControllerAuditState, queueId: string | null | undefined, canonicalId: string) {
	if (!queueId || !isQueueRetirement(queueId, canonicalId)) return;
	// A readable queue can outlive its audit row. Retire a surviving detail before
	// the queue drains, or the next boot will treat it as a fresh source job.
	let marker = state.auditIndex.get(queueId);
	if (!marker) {
		const detail = state.persistedTransactionLogs.find(log => log.transferId === queueId);
		if (detail) marker = buildAuditRow({ transferId: queueId, rowKind: "terminal", savedAt: detail.savedAt,
			eventCount: detail.events?.length ?? 0, lastEventAt: null, info: detail.transferInfo });
	}
	if (!marker) return;
	state.auditIndex.delete(queueId);
	state.auditRevisions.delete(queueId);
	state.logger.info(`Queued transfer ${queueId} continues as transfer ${canonicalId}`);
	try {
		await append(state, { ...marker, savedAt: Date.now(), supersededBy: canonicalId });
	} catch (err: unknown) {
		state.logger.error(
			`Audit ledger: failed to record that queued request ${queueId} continued as ${canonicalId} `
			+ `(${getErrorMessage(err)}). The transfer itself is unaffected. The request is no longer listed, `
			+ "but a controller restart will list it as in progress again unless that start can write "
			+ `${state.auditLedgerPath} while the detail record of ${canonicalId} is still retained.`,
		);
	}
}

async function migrateControllerAudit(state: ControllerAuditState): Promise<AuditRow[]> {
	const rows = [...state.persistedTransactionLogs]
		.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0))
		.map(entry => {
			const events = Array.isArray(entry.events) ? entry.events : [];
			const lastEvent = events.length ? events[events.length - 1] : null;
			return buildAuditRow({
				transferId: entry.transferId,
				rowKind: "terminal",
				savedAt: entry.savedAt || 0,
				eventCount: events.length,
				lastEventAt: lastEvent?.timestampMs ?? null,
				info: entry.transferInfo || {},
			});
		});
	const payload = rows.map(row => `${JSON.stringify(row)}
`).join("");
	await reportSave(state, "transferHistory", () => enqueueWrite(state.auditLedgerPath, () => writeOutputFile(state.auditLedgerPath, payload)));
	state.logger.info(
		`Audit ledger: migrated ${rows.length} transfer(s) from the detail store into `
		+ `${state.auditLedgerPath}. The detail store was not modified. NOTE: that store is a BOUNDED `
		+ "window (transaction_log_detail_entries), so this migration recovers only the transfers "
		+ "still inside it. Any older than the window are not represented — this is the full set the "
		+ "controller still holds, not necessarily the full set that ever ran.",
	);
	return rows;
}

export async function recordControllerAuditRow(state: ControllerAuditState, row: AuditRow) {
	try {
		await append(state, row);
		const existing = state.auditIndex.get(row.transferId);
		if (!(existing && existing.rowKind === "terminal" && row.rowKind === "start")) {
			state.auditIndex.set(row.transferId, row);
		}
		if (row.rowKind === "terminal") {
			state.auditRevisions.set(row.transferId, (state.auditRevisions.get(row.transferId) ?? 0) + 1);
		}
	} catch (err: unknown) {
		state.logger.error(
			`Audit ledger: failed to record ${row.rowKind} row for ${row.transferId} `
			+ `(${getErrorMessage(err)}). The transfer itself is unaffected and its detail entry is `
			+ "intact, but this transfer now has NO permanent audit row — it will disappear from the "
			+ `history when its detail entry ages out of the retention window. Check that `
			+ `${state.auditLedgerPath} is writable.`,
		);
	}
}
