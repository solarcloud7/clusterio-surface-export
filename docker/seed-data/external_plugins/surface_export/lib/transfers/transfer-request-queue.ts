import fs from "node:fs/promises";
import { fileProblemText } from "../storage/controller-files.js";
import { FailureLog, stackOf } from "../common/failure-log.js";
import { enqueueWrite, writeOutputFile } from "../storage/persist-queue.js";
import { isAdmissionSettled } from "../../shared/operation-lifecycle.js";
import { getErrorMessage, parseCanonicalTransferId } from "../../shared/utils.js";
import type { ActiveTransfer } from "../common/controller-types.js";

export interface QueuedTransferRequest {
	sourceInstanceId: number; sourcePlatformIndex: number; targetInstanceId: number;
	sourcePlatformUid?: string; forceName?: string; targetPlanet?: string | null; platformName?: string;
}
export interface QueueEntry {
	id: string;
	request: QueuedTransferRequest;
	operation: ActiveTransfer;
}
/** The journal could not be read or saved. The message has the raw cause for the log, `shown` is for people. */
class QueueFileError extends Error {
	constructor(message: string, readonly shown: string) { super(message); }
}
export const shownError = (error: unknown): string => error instanceof QueueFileError ? error.shown : getErrorMessage(error);

// Each try writes the whole file again, so a full disk must not be asked ten times per second. Half a minute is
// short enough that nobody has to restart the controller after freeing space.
const FIRST_WAIT_MS = 200, LONGEST_WAIT_MS = 30_000;

const instances = (entry: QueueEntry) => [entry.request.sourceInstanceId, entry.request.targetInstanceId];

// Admission retains each operation through cleanup/recovery. Capacity permits bounded
// overlap of external work; Factorio's shared scheduler still controls Lua job steps.
export class TransferRequestQueue {
	readonly entries = new Map<string, QueueEntry>();
	// Duplicates can find an admission in flight, but only durable entries may run.
	private readonly admitting = new Map<string, QueueEntry>();
	readonly handoffs = new Map<string, Readonly<{destination: number | null; cancelledBy?: string}>>();
	private running = new Set<string>();
	private timer?: ReturnType<typeof setTimeout>;
	private stopped = false;
	private pumping = false;
	private path?: string;
	private unavailable?: QueueFileError;
	/** The file does not hold the current queue. */
	private unsaved = false;
	/** When a failed save may be tried again: per transfer that wants to start, and under "" for the queue alone. */
	private readonly waits = new Map<string, { ms: number; until: number }>();
	private readonly failures = new FailureLog();
	get admissionError(): string | undefined { return this.unavailable?.shown; }

	constructor(private hooks: {
		run(entry: QueueEntry): Promise<void>;
		interrupted(entry: QueueEntry): Promise<void>;
		busyInstances(): number[];
		/** Called at every try, for a transfer that cannot start because of this instance or, without one, because the queue cannot be saved. */
		waiting?(entry: QueueEntry, instanceId?: number): void;
		capacity?(): number;
		error(error: unknown): void;
		save?(write: () => Promise<void>): Promise<void>;
	}) {}

	async init(path: string, legacyIds: Iterable<string> = []) {
		this.path = path;
		try { await this.load(legacyIds); this.wake(); }
		catch (error) {
			this.unavailable = new QueueFileError(`Transfer queue unavailable; repair its journal and restart: ${String(error)}`,
				error instanceof QueueFileError ? error.shown : fileProblemText("transferQueue", "unreadable"));
			this.hooks.error(new Error(`${this.unavailable.message} (${path})`));
		}
	}

	private async load(legacyIds: Iterable<string>) {
		let data;
		try { data = JSON.parse(await fs.readFile(this.path!, "utf8")); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; data = []; }
		const legacy = Array.isArray(data);
		if (!legacy && (data?.v !== 2 || !Array.isArray(data.handoffs))) throw new Error("Invalid transfer admission journal");
		const saved: QueueEntry[] = legacy ? data : data.entries;
		if (!Array.isArray(saved) || saved.length > 100 || saved.some(entry => !entry?.id || !entry.request || !entry.operation)) {
			throw new Error("Invalid transfer queue journal; preserved for diagnosis");
		}
		for (const binding of legacy ? [] : data.handoffs) {
			if (!Array.isArray(binding) || binding.length !== 2 || !parseCanonicalTransferId(binding[0])
				|| !binding[1] || (binding[1].destination !== null && (!Number.isSafeInteger(binding[1].destination) || binding[1].destination < 0))
				|| (binding[1].cancelledBy !== undefined && (typeof binding[1].cancelledBy !== "string" || !binding[1].cancelledBy))
				|| this.handoffs.has(binding[0])) throw new Error("Invalid or duplicate transfer admission");
			this.handoffs.set(binding[0], binding[1]);
		}
		if (legacy) {
			for (const id of [...legacyIds, ...saved.map(entry => entry.operation.transferId)]) {
				if (parseCanonicalTransferId(id)) this.handoffs.set(id, {destination: null});
			}
		}
		// Never replay an export after a process restart: delivery may have happened before the crash.
		for (const entry of saved) await this.hooks.interrupted(entry);
		await this.persist();
	}

	async claimHandoff(id: string, destination: number, cancelledBy?: string): Promise<void> {
		if (this.unavailable) throw this.unavailable;
		if (this.handoffs.has(id)) throw new Error(`Export ${id} already belongs to a handoff; create a new export`);
		this.handoffs.set(id, {destination, ...(cancelledBy ? {cancelledBy} : {})});
		await this.writeJournal({ handoff: true });
	}

	async cancelHandoff(id: string, destination: number, cancelledBy: string): Promise<void> {
		if (this.unavailable) throw this.unavailable;
		const binding = this.handoffs.get(id);
		if (!binding) return this.claimHandoff(id, destination, cancelledBy);
		if (binding.destination !== destination || (binding.cancelledBy && binding.cancelledBy !== cancelledBy)) {
			throw new Error(`Export ${id} belongs to another handoff`);
		}
		this.handoffs.set(id, { ...binding, cancelledBy });
		await this.writeJournal({ handoff: true });
	}

	find(request: QueuedTransferRequest) {
		return [...this.entries.values(), ...this.admitting.values()].find(entry => entry.request.sourceInstanceId === request.sourceInstanceId
			&& entry.request.sourcePlatformIndex === request.sourcePlatformIndex
			&& (entry.request.forceName || "player") === (request.forceName || "player"));
	}

	async add(entry: QueueEntry) {
		if (this.unavailable) throw this.unavailable;
		if (this.stopped) throw new Error("Controller is shutting down; transfer was not queued");
		if (this.entries.size + this.admitting.size >= 100) throw new Error("Transfer queue is full (100 requests)");
		this.admitting.set(entry.id, entry);
		try { await this.writeJournal({ admission: entry }); }
		finally { this.admitting.delete(entry.id); }
		this.wake();
	}

	persist() { return this.writeJournal(); }

	private async writeJournal({ admission, handoff }: { admission?: QueueEntry; handoff?: boolean } = {}) {
		if (this.unavailable) throw this.unavailable;
		const path = this.path;
		if (!path) {
			if (admission) this.entries.set(admission.id, admission);
			return;
		}
		// Handoffs reserve exports immediately. Snapshot the immutable bindings now so
		// a later claim or cancellation cannot ride along on an earlier write.
		const handoffs = [...this.handoffs];
		await enqueueWrite(path, async () => {
			if (this.unavailable) throw this.unavailable;
			try {
				// Only include admissions committed by preceding writes, plus this one.
				const entries = [...this.entries.values()];
				if (admission) entries.push(admission);
				const value = JSON.stringify({ v: 2, handoffs, entries: entries.map(entry => ({ ...entry,
					operation: { ...entry.operation, validationTimeout: undefined, timing: undefined } })) });
				this.unsaved = false;
				const write = () => writeOutputFile(path, value);
				await (this.hooks.save ? this.hooks.save(write) : write());
				if (admission) this.entries.set(admission.id, admission);
				this.waits.clear();
				this.failures.worked("save");
			} catch (error) {
				const shown = fileProblemText("transferQueue", "unsaved");
				if (!handoff) {
					this.unsaved = true;
					this.wake();
					throw new QueueFileError(getErrorMessage(error), shown);
				}
				// Fence already queued writes before they can publish the failed binding.
				this.unavailable = new QueueFileError(`Transfer admission could not be persisted; restart after repairing the journal: ${String(error)}`, shown);
				throw this.unavailable;
			}
		});
	}

	private wake() {
		if (this.stopped || this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.pump().then(() => this.failures.worked("pump"), error => {
				if (this.failures.isNew("pump", error)) this.hooks.error(stackOf(error));
			});
		}, 100);
		this.timer.unref();
	}

	private mustWait(key: string) { return (this.waits.get(key)?.until ?? 0) > performance.now(); }

	/** Returns whether the file holds the queue now. After a failure the next try under the same key comes later. */
	private save(key: string): Promise<boolean> {
		return this.persist().then(() => true, (error: unknown) => {
			const ms = Math.min((this.waits.get(key)?.ms ?? FIRST_WAIT_MS / 2) * 2, LONGEST_WAIT_MS);
			this.waits.set(key, { ms, until: performance.now() + ms });
			this.logUnsaved(error);
			return false;
		});
	}

	private logUnsaved(error: unknown) {
		if (!this.failures.isNew("save", error)) return;
		this.hooks.error(this.unavailable ? error
			: `The transfer queue cannot be saved, so no transfer can start. The controller keeps trying. ${getErrorMessage(error)}`);
	}

	async pump() {
		if (this.pumping || this.stopped || this.unavailable) return;
		this.pumping = true;
		try {
			for (const [id, entry] of this.entries) {
				if (!this.running.has(id) && isAdmissionSettled(entry.operation)) { this.entries.delete(id); this.unsaved = true; }
			}
			const configured = this.hooks.capacity?.() ?? 1;
			const capacity = Number.isInteger(configured) && configured >= 1 && configured <= 4 ? configured : 1;
			// Unknown/recovering ownership blocks an instance regardless of normal capacity.
			const occupied = new Map(this.hooks.busyInstances().map(id => [id, Infinity]));
			const reserve = (entry: QueueEntry) => {
				for (const id of new Set(instances(entry))) occupied.set(id, (occupied.get(id) ?? 0) + 1);
			};
			for (const entry of this.entries.values()) {
				if (entry.operation.status !== "queued" || this.running.has(entry.id)) {
					reserve(entry);
				}
			}
			for (const entry of this.entries.values()) {
				if (this.stopped || this.unavailable) break;
				if (entry.operation.status !== "queued" || this.running.has(entry.id)) continue;
				const busy = instances(entry).find(id => (occupied.get(id) ?? 0) >= capacity);
				// Preserve FIFO for overlapping routes; independent pairs can run concurrently.
				if (busy !== undefined) {
					this.hooks.waiting?.(entry, busy);
					for (const id of instances(entry)) occupied.set(id, Infinity);
					continue;
				}
				reserve(entry);
				if (this.mustWait(entry.id)) continue;
				this.running.add(entry.id);
				entry.operation.status = "preparing";
				const saved = await this.save(entry.id);
				if (!saved || this.stopped || this.unavailable) {
					this.running.delete(entry.id);
					entry.operation.status = "queued";
					if (!saved) this.hooks.waiting?.(entry);
					// The file already says that it starts.
					if (saved) this.unsaved = true;
					continue;
				}
				void this.hooks.run(entry).catch(error => {
					if (error instanceof QueueFileError) this.logUnsaved(error);
					else this.hooks.error(stackOf(error));
				}).finally(() => {
					this.running.delete(entry.id);
					this.wake();
				});
			}
			// The next try of a waiting transfer saves the whole queue.
			if (this.unsaved && !this.unavailable && !["", ...this.entries.keys()].some(key => this.mustWait(key))) await this.save("");
		} finally {
			this.pumping = false;
			if (this.entries.size || this.unsaved) this.wake();
		}
	}

	stop() {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
	}
}
