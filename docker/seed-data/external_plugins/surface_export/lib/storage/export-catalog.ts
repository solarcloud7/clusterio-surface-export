import * as lib from "@clusterio/lib";
import { timed, timedSync, timingContext } from "../history/timing.js";
import { stackOf } from "../common/failure-log.js";
import { unreadableFile, type ControllerFile } from "./controller-files.js";
import type { StoredExport } from "../common/controller-types.js";
import type { PlatformExportEvent } from "../../messages.js";
import { makeCanonicalTransferId, PLUGIN_NAME } from "../../helpers.js";

export interface ExportCatalogHost {
	readonly controller: { config: { get(name: string): unknown } };
	readonly logger: lib.Logger;
	platformStorage: Map<string, StoredExport>;
	storageLoadError: string | null;
	unsavedFiles?: Set<ControllerFile>;
	txLogger: {
		clock(id: string): ReturnType<typeof timingContext.getStore> extends infer S ? NonNullable<S> : never;
		captureStoredTiming(stored: StoredExport): void;
	};
	subscriptions: {
		queueTreeBroadcast(forceName: string): void;
	};
	handlePlatformExport(event: PlatformExportEvent): Promise<void>;
	handlePlatformExportMeasured(event: PlatformExportEvent): Promise<void>;
	cleanupOldExports(maxStorage: number): void;
	persistStorage(): Promise<unknown>;
}

export async function receivePlatformExport(host: ExportCatalogHost, event: PlatformExportEvent, src: lib.Address): Promise<void> {
	// Clusterio checks that the sending host owns src. Bind the payload to that address
	// before it can claim the canonical slot used by both push and cache recovery.
	if (src.type !== lib.Address.instance || src.id !== event.instanceId) {
		host.logger.warn("Ignored platform export with mismatched sender");
		return;
	}
	await host.handlePlatformExport(event);
}

// The orchestrator also calls this after verifying a retained export's job and epoch.
export async function handlePlatformExport(host: ExportCatalogHost, event: PlatformExportEvent): Promise<void> {
	const id = makeCanonicalTransferId(event.instanceId, event.exportId);
	return timingContext.run(host.txLogger.clock(id), () => timed("Artifact receipt and storage", "inclusive", () => host.handlePlatformExportMeasured(event)));
}

export async function handlePlatformExportMeasured(host: ExportCatalogHost, event: PlatformExportEvent): Promise<void> {
	const sourceExportId = event.exportId;
	const canonicalExportId = makeCanonicalTransferId(event.instanceId, sourceExportId);
	if (host.platformStorage.has(canonicalExportId)) return;
	host.logger.info(`Received platform export: ${canonicalExportId} (source ${sourceExportId}) from instance ${event.instanceId} (${event.platformName})`);

	try {
		const serializedSize = timedSync("Artifact serialization", () => Buffer.byteLength(JSON.stringify(event.exportData), "utf8"));
		host.platformStorage.set(canonicalExportId, {
			exportId: canonicalExportId,
			sourceExportId,
			platformName: event.platformName,
			platformIndex: event.platformIndex ?? null,
			instanceId: event.instanceId,
			exportData: event.exportData,
			exportMetrics: event.exportMetrics || null,
			timestamp: event.timestamp,
			size: serializedSize,
		});

		host.logger.info(`Stored platform export: ${canonicalExportId}`);
		host.txLogger.captureStoredTiming(host.platformStorage.get(canonicalExportId)!);

		const maxStorage = Number(host.controller.config.get(`${PLUGIN_NAME}.max_storage_size`));
		if (Number.isFinite(maxStorage) && host.platformStorage.size > maxStorage) {
			host.cleanupOldExports(maxStorage);
		}
		await timed("Artifact storage write", "inclusive", () => host.persistStorage());
		host.subscriptions.queueTreeBroadcast("player");
	} catch (err: unknown) {
		host.logger.error(`Error handling platform export: ${stackOf(err)}`);
	}
}

export function cleanupOldExports(host: Pick<ExportCatalogHost, "platformStorage" | "logger" | "subscriptions">, maxStorage: number): void {
	const entries = Array.from(host.platformStorage.entries());
	entries.sort((a, b) => a[1].timestamp - b[1].timestamp);

	const toRemove = entries.length - maxStorage;
	if (toRemove <= 0) {
		return;
	}
	for (let i = 0; i < toRemove; i++) {
		const exportId = entries[i][0];
		host.platformStorage.delete(exportId);
		host.logger.verbose(`Removed old export: ${exportId}`);
	}

	host.logger.info(`Cleaned up ${toRemove} old exports, now at ${host.platformStorage.size}`);
	host.subscriptions.queueTreeBroadcast("player");
}

export function listStoredExports(host: Pick<ExportCatalogHost, "platformStorage">) {
	return Array.from(host.platformStorage.values()).map(data => ({
		exportId: data.exportId,
		sourceExportId: data.sourceExportId ?? null,
		platformName: data.platformName,
		instanceId: data.instanceId,
		timestamp: data.timestamp,
		size: data.size ?? Buffer.byteLength(JSON.stringify(data.exportData || {}), "utf8"),
	}));
}

export async function handleListExportsRequest(host: Pick<ExportCatalogHost, "platformStorage" | "storageLoadError" | "unsavedFiles">) {
	const unreadable = unreadableFile(host, "exports");
	if (unreadable) throw new lib.UnavailableError(unreadable);
	return listStoredExports(host);
}

export async function handleGetStoredExportRequest(
	host: Pick<ExportCatalogHost, "platformStorage" | "storageLoadError" | "unsavedFiles">,
	request: { exportId: string },
) {
	const { exportId } = request;
	const stored = host.platformStorage.get(exportId);
	if (!stored) {
		return { success: false, error: unreadableFile(host, "exports") ?? `Export not found: ${exportId}` };
	}

	return {
		success: true,
		exportId: stored.exportId,
		platformName: stored.platformName,
		instanceId: stored.instanceId,
		timestamp: stored.timestamp,
		size: stored.size ?? Buffer.byteLength(JSON.stringify(stored.exportData || {}), "utf8"),
		sourceExportId: stored.sourceExportId ?? null,
		exportData: stored.exportData,
	};
}
