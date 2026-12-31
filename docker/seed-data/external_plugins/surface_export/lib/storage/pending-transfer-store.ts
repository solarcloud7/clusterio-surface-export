import fs from "node:fs/promises";
import { getErrorMessage } from "../../helpers.js";
import { FailureLog, stackOf } from "../common/failure-log.js";
import type { PendingTransferIntent } from "../common/controller-types.js";
import { fileProblemText, reportSave, type ControllerFileState } from "./controller-files.js";
import { enqueueWrite, writeOutputFile } from "./persist-queue.js";

export interface PendingTransferStoreHost extends ControllerFileState {
	logger: {
		info(msg: string): void;
		warn(msg: string): void;
		error(msg: string): void;
	};
	onPendingChanged?: () => void;
}

/**
 * Owns durable in-flight transfer recovery intents (`surface_export_pending_transfers.json`).
 * Every mutation updates the in-memory map, notifies hold listeners, and serializes writes
 * through the persistence queue so callers never have to coordinate those steps manually.
 */
export class PendingTransferStore {
	private entriesMap = new Map<string, PendingTransferIntent>();
	private filePath: string | null = null;
	private readonly failures = new FailureLog();
	loadError: string | null = null;

	constructor(private readonly host: PendingTransferStoreHost) {}

	/** Underlying map exposed for read-only consumers and legacy test fixtures. */
	get map(): Map<string, PendingTransferIntent> {
		return this.entriesMap;
	}

	set map(next: Map<string, PendingTransferIntent>) {
		this.entriesMap = next;
	}

	get size(): number {
		return this.entriesMap.size;
	}

	has(transferId: string): boolean {
		return this.entriesMap.has(transferId);
	}

	get(transferId: string): PendingTransferIntent | undefined {
		return this.entriesMap.get(transferId);
	}

	values(): IterableIterator<PendingTransferIntent> {
		return this.entriesMap.values();
	}

	keys(): IterableIterator<string> {
		return this.entriesMap.keys();
	}

	async load(filePath: string): Promise<void> {
		this.filePath = filePath;
		try {
			const content = await fs.readFile(filePath, "utf8");
			const entries = JSON.parse(content);
			if (!Array.isArray(entries) || entries.some(e => !e || typeof e.transferId !== "string"
				|| !Number.isInteger(e.sourceInstanceId) || !Number.isInteger(e.targetInstanceId))) {
				throw new Error("Invalid pending transfer records");
			}
			for (const entry of entries as PendingTransferIntent[]) {
				this.entriesMap.set(entry.transferId, entry);
			}
			if (this.entriesMap.size > 0) {
				this.host.logger.info(`Loaded ${this.entriesMap.size} pending transfer intent(s) from disk`);
			}
		} catch (err: unknown) {
			const code = (err as { code?: string }).code;
			if (code === "ENOENT") return;
			this.host.logger.error(`Failed to load pending transfers from ${filePath}: ${getErrorMessage(err)}. `
				+ "The file is kept as it is and never written; new transfers are refused until it is repaired and the controller restarted.");
			this.loadError = getErrorMessage(err);
		}
	}

	async persist(requiredTransferId?: string): Promise<boolean> {
		try {
			if (this.loadError) throw new Error(fileProblemText("openTransfers", "unreadable"));
			if (requiredTransferId && !this.entriesMap.has(requiredTransferId)) {
				throw new Error(`Recovery intent unavailable for ${requiredTransferId}`);
			}
			const filePath = this.filePath;
			if (!filePath) return true;
			const payload = JSON.stringify(Array.from(this.entriesMap.values()), null, 2);
			await reportSave(this.host, "openTransfers", () => enqueueWrite(filePath, () => writeOutputFile(filePath, payload)));
			this.failures.worked("openTransfers");
			return true;
		} catch (err: unknown) {
			if (this.failures.isNew("openTransfers", err)) {
				this.host.logger.error(`Failed to persist pending transfers: ${stackOf(err)}`);
			}
			if (requiredTransferId) {
				throw this.host.unsavedFiles?.has("openTransfers") ? new Error(fileProblemText("openTransfers", "unsaved")) : err;
			}
			return false;
		}
	}

	set(intent: PendingTransferIntent, deferWrite = false): void {
		// Unresolved recovery authority is not log retention. Only explicit resolution removes it.
		this.entriesMap.set(intent.transferId, intent);
		this.host.onPendingChanged?.();
		if (!deferWrite) void this.persist();
	}

	/** Records an intent and awaits its durable write. Rolls back the in-memory entry if writing fails. */
	async recordAndPersist(intent: PendingTransferIntent): Promise<void> {
		this.entriesMap.set(intent.transferId, intent);
		this.host.onPendingChanged?.();
		try {
			await this.persist(intent.transferId);
		} catch (err: unknown) {
			this.entriesMap.delete(intent.transferId);
			this.host.onPendingChanged?.();
			throw err;
		}
	}

	/** Marks an existing pending intent for source rollback and awaits its durable write. */
	async markRollback(
		transferId: string,
		details: { reason?: string; validation?: PendingTransferIntent["rollbackValidation"] } = {},
	): Promise<boolean> {
		const intent = this.entriesMap.get(transferId);
		if (!intent) return false;
		intent.rollbackPending = true;
		if (details.reason !== undefined) intent.rollbackReason = details.reason;
		if (details.validation !== undefined) intent.rollbackValidation = details.validation;
		await this.persist(transferId);
		return true;
	}

	/** Removes a resolved intent from memory, notifies holds, and starts persisting the removal. */
	retire(transferId: string): { intent: PendingTransferIntent; persisted: Promise<boolean> } | null {
		const intent = this.entriesMap.get(transferId);
		if (!intent) return null;
		this.entriesMap.delete(transferId);
		this.host.onPendingChanged?.();
		return { intent, persisted: this.persist() };
	}
}
