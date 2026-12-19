/**
 * The plugin's per-instance settings as the Settings tab edits them, with the limits the instance
 * checks when it starts. The tab refuses a number the instance would refuse, so a value saved
 * there cannot stop an instance from configuring at its next start.
 */
export const BELT_BUDGET_MAX = 1_000_000;

/**
 * Completed exports each instance keeps in its save. Sent to the game at every instance start, so a save
 * that stored another number from the removed max_export_cache_size setting goes back to this one.
 */
export const EXPORTS_KEPT_IN_SAVE = 10;

export interface InstanceSetting {
	name: string;
	kind: "number" | "boolean";
	group: "work" | "diagnostics";
	unit?: string;
	min?: number;
	max?: number;
	/** The switch only works while this other setting is on. */
	needs?: string;
}

export const PLANETS_FIELD = "surface_export.planets";

export const INSTANCE_SETTINGS: readonly InstanceSetting[] = [
	{ name: "surface_export.batch_size", kind: "number", group: "work", unit: "entities", min: 1 },
	{ name: "surface_export.belt_batch_size", kind: "number", group: "work", unit: "items", min: 1, max: BELT_BUDGET_MAX },
	{ name: "surface_export.belt_capture_budget", kind: "number", group: "work", unit: "belts", min: 1, max: BELT_BUDGET_MAX },
	{ name: "surface_export.show_progress", kind: "boolean", group: "work" },
	{ name: "surface_export.sectioned_codec", kind: "boolean", group: "work" },
	{ name: "surface_export.debug_mode", kind: "boolean", group: "diagnostics" },
	{ name: "surface_export.belt_trace", kind: "boolean", group: "diagnostics" },
	{ name: "surface_export.profile_batches", kind: "boolean", group: "diagnostics" },
	{ name: "surface_export.debug_destination_snapshot", kind: "boolean", group: "diagnostics", needs: "surface_export.debug_mode" },
];

/** Why the instance would refuse this value at its next start, or null when it would accept it. */
export function instanceSettingProblem(setting: InstanceSetting, value: unknown): string | null {
	if (setting.kind === "boolean") return typeof value === "boolean" ? null : "Choose on or off.";
	const min = setting.min ?? 1;
	const range = setting.max ? `Enter a whole number from ${min} to ${setting.max}.` : `Enter a whole number of ${min} or more.`;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) return range;
	return setting.max !== undefined && value > setting.max ? range : null;
}
