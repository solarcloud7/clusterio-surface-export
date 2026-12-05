import fs from "fs/promises";
import { enqueueWrite, writeOutputFile } from "./persist-queue.js";
import { getErrorMessage } from "../helpers.js";
import { ONE_GATE_NAME } from "../shared/dto.js";
import { linkKey, parseLinkKey, type GatewayLinkPair } from "../shared/gateway-links.js";

export const GATEWAY_LINKS_FILENAME = "surface_export_gateways.json";

type Logger = { info(message: string): void; warn(message: string): void; error(message: string): void };

export interface GatewayLinkChange {
	link: readonly GatewayLinkPair[];
	unlink: readonly GatewayLinkPair[];
}

interface LinkState {
	keys: Set<string>;
	ignored: unknown[];
}

function sortedPairs(keys: Iterable<string>): GatewayLinkPair[] {
	return [...keys].map(parseLinkKey).filter((pair): pair is GatewayLinkPair => pair !== null)
		.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

function isPair(value: unknown): value is GatewayLinkPair {
	return Array.isArray(value) && value.length === 2 && value.every(id => Number.isSafeInteger(id)) && value[0] < value[1];
}

function readPairs(saved: { version?: unknown; links?: unknown; ignored?: unknown }): LinkState {
	if (saved.version !== 2 || !Array.isArray(saved.links) || !saved.links.every(isPair)
		|| (saved.ignored !== undefined && !Array.isArray(saved.ignored))) {
		throw new Error("not a version 2 list of [lower instance id, higher instance id] pairs");
	}
	const keys = new Set((saved.links as GatewayLinkPair[]).map(([a, b]) => linkKey(a, b)));
	if (keys.size !== saved.links.length) throw new Error("a pair of servers is listed twice");
	return { keys, ignored: (saved.ignored as unknown[] | undefined) ?? [] };
}

function readOneWayEntries(entries: unknown[], logger: Logger): LinkState {
	const keys = new Set<string>();
	const ignored: unknown[] = [];
	for (const entry of entries) {
		if (!(Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && Array.isArray(entry[1]))) {
			throw new Error("Invalid gateway entry");
		}
		const [key, targets] = entry as [string, unknown[]];
		if (!targets.every(target => {
			const link = target as { targetInstanceId?: unknown; targetGateway?: unknown } | null;
			return Boolean(link) && Number.isSafeInteger(link!.targetInstanceId) && typeof link!.targetGateway === "string" && link!.targetGateway.length > 0;
		})) {
			throw new Error(`Invalid targets for gateway '${key}'`);
		}
		const match = /^(-?\d+):(.+)$/.exec(key);
		const sourceInstanceId = match ? Number(match[1]) : NaN;
		if (!match || !Number.isSafeInteger(sourceInstanceId) || match[2] !== ONE_GATE_NAME) {
			ignored.push(entry);
			logger.warn(`Gateway link entry '${key}' is not a Gateway link of one server and is not read; it is kept in the file unchanged`);
			continue;
		}
		for (const target of targets as Array<{ targetInstanceId: number }>) {
			if (target.targetInstanceId !== sourceInstanceId) keys.add(linkKey(sourceInstanceId, target.targetInstanceId));
		}
	}
	logger.info(`Read ${keys.size} gateway link(s) from a file of one-way links: each one now works in both directions, `
		+ "and the file is written as pairs at the next link change");
	return { keys, ignored };
}

export class GatewayLinks {
	private state: LinkState = { keys: new Set(), ignored: [] };
	private file: string | null = null;
	private queue: Promise<void> = Promise.resolve();
	loadError: string | null = null;

	constructor(private readonly logger: Logger) {}

	async load(file: string): Promise<void> {
		this.file = file;
		try {
			const saved: unknown = JSON.parse(await fs.readFile(file, "utf8"));
			this.state = Array.isArray(saved) ? readOneWayEntries(saved, this.logger)
				: readPairs((saved ?? {}) as { version?: unknown; links?: unknown; ignored?: unknown });
			this.logger.info(`Loaded ${this.state.keys.size} gateway link(s)`);
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
			this.state = { keys: new Set(), ignored: [] };
			this.loadError = `Gateway links in ${file} are unreadable (${getErrorMessage(err)}); `
				+ "no server reaches another through its Gateway (coloured portals still lead to their servers) "
				+ "and links cannot be changed until the file is repaired and the controller restarted";
			this.logger.error(this.loadError);
		}
	}

	pairs(): GatewayLinkPair[] {
		return sortedPairs(this.state.keys);
	}

	change(change: GatewayLinkChange): Promise<GatewayLinkPair[]> {
		const run = this.queue.then(async () => {
			if (this.loadError) throw new Error(this.loadError);
			const keys = new Set(this.state.keys);
			for (const [a, b] of change.link) keys.add(linkKey(a, b));
			for (const [a, b] of change.unlink) keys.delete(linkKey(a, b));
			const changed = sortedPairs([...keys].filter(key => !this.state.keys.has(key))
				.concat([...this.state.keys].filter(key => !keys.has(key))));
			if (!changed.length) return [];
			const next = { keys, ignored: this.state.ignored };
			await this.write(next);
			this.state = next;
			return changed;
		});
		this.queue = run.then(() => undefined, () => undefined);
		return run;
	}

	async flush(): Promise<void> {
		let pending: Promise<void>;
		do {
			pending = this.queue;
			await pending;
		} while (pending !== this.queue);
	}

	private async write(next: LinkState): Promise<void> {
		const file = this.file;
		if (!file) return;
		const links = sortedPairs(next.keys);
		const payload = JSON.stringify(next.ignored.length ? { version: 2, links, ignored: next.ignored } : { version: 2, links }, null, 2);
		try {
			await enqueueWrite(file, () => writeOutputFile(file, payload));
		} catch (err: unknown) {
			this.logger.error(`Gateway links could not be saved to ${file}: ${getErrorMessage(err)}; the last saved links stay in effect`);
			throw new Error(`the link change could not be written to disk (${getErrorMessage(err)}), so it was not applied`);
		}
	}
}
