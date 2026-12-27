import fs from "node:fs/promises";
import type { Controller, InstanceRecord } from "@clusterio/controller";
import type { PlayerEvent } from "@clusterio/lib";
import { AnnouncePlayerTravelRequest } from "../../messages.js";
import { getErrorMessage } from "../../helpers.js";
import { FailureLog } from "../common/failure-log.js";
import { enqueueWrite, writeOutputFile } from "../storage/persist-queue.js";

/** Remembers the last server of each player, and announces a player who joins another one. */
export class PlayerTravel {
	private locations = new Map<string, number>();
	private file?: string;
	private readonly failures = new FailureLog();
	/** Why the file could not be read. It is then never written. */
	loadError: string | null = null;
	/** Runs each write of the file. The controller shows on the page when one fails. */
	save = (write: () => Promise<void>): Promise<void> => write();

	constructor(
		private readonly controller: Pick<Controller, "instances" | "sendTo">,
		private readonly logger: { warn(message: string): void },
	) {}

	async load(file: string): Promise<void> {
		this.file = file;
		this.locations = new Map();
		try {
			const saved = JSON.parse(await fs.readFile(file, "utf8"));
			if (saved?.version !== 1 || !Array.isArray(saved.locations) || saved.locations.some((entry: unknown) =>
				!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !entry[0]
				|| !Number.isSafeInteger(entry[1]) || entry[1] < 0)) throw new Error("Invalid player location history");
			this.locations = new Map(saved.locations.map(([name, id]: [string, number]) => [name.toLowerCase(), id]));
		} catch (error: unknown) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				this.file = undefined;
				this.loadError = getErrorMessage(error);
				this.logger.warn(`Player travel history unavailable (${file}): ${this.loadError}`);
			}
		}
	}

	private async persist(): Promise<void> {
		const file = this.file;
		if (!file) return;
		const payload = JSON.stringify({version: 1, locations: [...this.locations]});
		try {
			await this.save(() => enqueueWrite(file, () => writeOutputFile(file, payload)));
			this.failures.worked("save");
		} catch (error: unknown) {
			if (this.failures.isNew("save", error)) this.logger.warn(`Player travel history could not be saved: ${getErrorMessage(error)}`);
		}
	}

	async onPlayerEvent(instance: InstanceRecord, event: PlayerEvent): Promise<void> {
		const playerKey = event.name.toLowerCase();
		const previousId = this.locations.get(playerKey);
		if (event.type === "leave") {
			if (previousId === undefined) {
				this.locations.set(playerKey, instance.id);
				await this.persist();
			}
			return;
		}
		if (event.type !== "join") return;
		this.locations.set(playerKey, instance.id);
		if (previousId !== instance.id) await this.persist();
		if (previousId === undefined || previousId === instance.id) return;
		const previous = this.controller.instances.get(previousId);
		if (!previous || previous.isDeleted || !instance.config.get("surface_export.load_plugin")) return;
		void Promise.resolve().then(() => this.controller.sendTo({ instanceId: instance.id }, new AnnouncePlayerTravelRequest(
			event.name, String(previous.config.get("instance.name")), String(instance.config.get("instance.name")),
		))).then(result => {
			if (!result.success) this.logger.warn(`Player travel announcement skipped: ${result.error}`);
		}).catch((error: unknown) => {
			this.logger.warn(`Player travel announcement unavailable: ${getErrorMessage(error)}`);
		});
	}
}
