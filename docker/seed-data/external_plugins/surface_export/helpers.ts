import type { ExportData, ExportVerification, ImportMetrics } from "./messages.js";

export const PLUGIN_NAME = "surface_export";

export const RCON_CHUNK_SIZE = 100_000;
export const DEFAULT_VALIDATION_TIMEOUT_SECONDS = 30;
export const MIN_VALIDATION_TIMEOUT_SECONDS = 5;
export const MAX_VALIDATION_TIMEOUT_SECONDS = 120;
export const STORAGE_FILENAME = "surface_export_storage.json";
export const GATEWAY_CONFIG_SINGLE_LIMIT = 7000;
export const GATEWAY_CONFIG_CHUNK_SIZE = 40_000;

export function toAsciiJson(json: string): string {
	return json.replace(/[\u007f-\uffff]/g,
		ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function simpleChecksum(ascii: string): string {
	let hash = 0;
	for (let i = 0; i < ascii.length; i++) {
		hash = (hash * 31 + ascii.charCodeAt(i)) % 4294967296;
	}
	return hash.toString(16).padStart(8, "0");
}

export function bracketWrap(text: string): string {
	for (let level = 1; level < 10; level++) {
		const eq = "=".repeat(level);
		if (!(text + "]").includes(`]${eq}]`)) {
			return `[${eq}[${text}]${eq}]`;
		}
	}
	throw new Error("no safe long-bracket level found for payload");
}

export { getErrorMessage, generateOperationId, makeCanonicalTransferId, parseCanonicalTransferId } from "./shared/utils.js";

export function isSessionLostError(err: unknown): boolean {
	return typeof err === "object" && err !== null
		&& (err as { code?: unknown }).code === "SessionLost";
}

/** Whether the game refused an unlock only because the ship has no lock. A ship's name in the text must not look like it. */
export function isBenignUnlockError(text: string): boolean {
	const error = text.trim().replace(/^ERROR:/, "");
	// Servers up to 0.13.0-beta.5 send only the sentences. They can go in the second release after it.
	return error.startsWith("platform_not_locked:") || /^(Platform not locked: index|No locked platforms)/.test(error);
}

export function toFiniteNumber(value: unknown): number | null {
	const numeric = Number(value);
	return Number.isFinite(numeric) ? numeric : null;
}

export function coercePlatformIndex(value: unknown): number | null {
	const numeric = Number(value);
	return Number.isInteger(numeric) ? numeric : null;
}

export function normalizeExportMetrics(raw: Record<string, unknown> | null | undefined): Record<string, number> {
	if (!raw || typeof raw !== "object") {
		return {};
	}

	const normalized: Record<string, unknown> = {};
	const mappings: Array<[string, string]> = [
		["requestExportAndLockMs", "requestExportAndLockMs"],
		["waitForControllerStoreMs", "waitForControllerStoreMs"],
		["controllerExportPrepTotalMs", "controllerExportPrepTotalMs"],
		["async_export_ticks", "instanceAsyncExportTicks"],
		["async_export_ms", "instanceAsyncExportMs"],
		["async_export_seconds", "instanceAsyncExportSeconds"],
		["entity_count", "exportedEntityCount"],
		["tile_count", "exportedTileCount"],
		["atomic_belt_entities", "atomicBeltEntitiesScanned"],
		["atomic_belt_item_stacks", "atomicBeltItemStacksCaptured"],
		["uncompressed_bytes", "uncompressedPayloadBytes"],
		["compressed_bytes", "compressedPayloadBytes"],
		["compression_reduction_pct", "compressionReductionPct"],
		["schedule_record_count", "scheduleRecordCount"],
		["schedule_interrupt_count", "scheduleInterruptCount"],
	];

	for (const [fromKey, toKey] of mappings) {
		const value = raw[fromKey];
		if (value !== undefined && value !== null) normalized[toKey] = toFiniteNumber(value) ?? value;
	}

	return normalized as Record<string, number>;
}

export interface FactorioInstance {
	sendRcon(command: string, expectEmpty?: boolean): Promise<string>;
}


export function chunkify(chunkSize: number, data: string): string[] {
	const chunks: string[] = [];
	for (let i = 0; i < data.length; i += chunkSize) {
		chunks.push(data.slice(i, i + chunkSize));
	}
	return chunks;
}

export function buildPayloadMetrics(exportData: ExportData | Record<string, unknown> | null | undefined) {
	const verification = (exportData?.verification || {}) as ExportVerification;
	const itemCounts = (verification.item_counts || {}) as Record<string, number>;
	const fluidCounts = (verification.fluid_counts || {}) as Record<string, number>;
	const payload = typeof exportData?.payload === "string" ? exportData.payload : null;
	const stats = (exportData?.stats && typeof exportData.stats === "object"
		? exportData.stats
		: {}) as { entity_count?: number; tile_count?: number };
	return {
		payloadMetrics: {
			isCompressed: Boolean(exportData?.compressed),
			compressionType: typeof exportData?.compression === "string" ? exportData.compression : "none",
			payloadSizeKB: payload ? Math.round(payload.length / 1024 * 10) / 10 : null,
			entityCount: Number(stats.entity_count || 0),
			tileCount: Number(stats.tile_count || 0),
			uniqueItemTypes: Object.keys(itemCounts).length,
			totalItemCount: Object.values(itemCounts).reduce((sum, c) => sum + c, 0),
			uniqueFluidTypes: Object.keys(fluidCounts).length,
			totalFluidVolume: Math.round(Object.values(fluidCounts).reduce((sum, c) => sum + c, 0) * 10) / 10,
		},
		itemCounts: verification.item_counts,
		fluidCounts: verification.fluid_counts,
	};
}

export function buildImportMetrics(raw: Record<string, unknown> | null | undefined, durationTicks: number | null = null): ImportMetrics | null {
	if (!raw && durationTicks === null) return null;
	const input: Record<string, unknown> = raw && typeof raw === "object" ? raw : {};
	const nonNegInt = (value: unknown): number | undefined => (
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
	);
	const count = (key: string): number => Number(input[key] || 0);
	const metrics: ImportMetrics = {
		tiles_placed: count("tiles_placed"),
		entities_created: count("entities_created"),
		entities_failed: count("entities_failed"),
		entities_skipped: count("entities_skipped"),
		entities_mapped: count("entities_mapped"),
		fluids_restored: count("fluids_restored"),
		belt_items_restored: count("belt_items_restored"),
		belt_state_applied: count("belt_state_applied"),
		belt_state_unmatched: count("belt_state_unmatched"),
		belt_state_failed: count("belt_state_failed"),
		belt_state_merge_discarded: count("belt_state_merge_discarded"),
		belt_state_declined: count("belt_state_declined"),
		inventory_state_applied: count("inventory_state_applied"),
		inventory_state_declined: count("inventory_state_declined"),
		inventory_state_failed: count("inventory_state_failed"),
		circuits_connected: count("circuits_connected"),
		copper_pruned: count("copper_pruned"),
		proxies_linked: count("proxies_linked"),
		total_items: count("total_items"),
		total_fluids: count("total_fluids"),
	};
	const tickKeys = ["tiles_ticks", "entities_ticks", "fluids_ticks", "belts_ticks", "state_ticks", "validation_ticks", "total_ticks"] as const;
	for (const key of tickKeys) {
		const ticks = nonNegInt(input[key] ?? (key === "total_ticks" ? durationTicks : undefined));
		if (ticks !== undefined) metrics[key] = ticks;
	}
	if (Array.isArray(input.phase_ticks)) {
		metrics.phaseTicks = input.phase_ticks.filter(
			(entry): entry is NonNullable<ImportMetrics["phaseTicks"]>[number] => Boolean(
				entry && typeof entry === "object"
				&& typeof (entry as { name?: unknown }).name === "string"
				&& Number.isSafeInteger((entry as { start_tick?: unknown }).start_tick)
				&& Number.isSafeInteger((entry as { end_tick?: unknown }).end_tick),
			),
		);
	}
	return metrics;
}
