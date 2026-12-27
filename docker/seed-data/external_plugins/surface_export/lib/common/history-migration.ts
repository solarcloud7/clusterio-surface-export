import { enqueueWrite, writeOutputFile } from "../storage/persist-queue.js";
import { reportSave } from "../storage/controller-files.js";
import { buildAuditRow, type AuditRow } from "../history/audit-ledger.js";
import type { ControllerAuditState } from "../history/controller-audit.js";

/** Runs once, for a controller that has transfer details but no transfer history file yet. */
export async function migrateControllerAudit(state: ControllerAuditState): Promise<AuditRow[]> {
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
