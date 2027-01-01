import { INSTANCE_SETTINGS, PLANETS_FIELD } from "../../shared/instance-settings.js";
import { getErrorMessage } from "../../shared/utils.js";
import { configuredPlanets } from "../../shared/planets.js";

export type Target = "cluster" | number;
export type Value = string | boolean | number | null;
export type Values = Record<string, Value>;
export type Field = {
	name: string; label: string; help: string; group: string; applies: string;
	kind: "number" | "boolean" | "policy" | "planets"; min?: number; max?: number; unit?: string; needs?: string;
};

export const limit = "surface_export.max_inflight_transfers_per_instance";
export const policy = "surface_export.platform_source_of_truth";
export const profile = "surface_export.profile_batches";
const passengers = "After the source receives the rule, on the next gateway transfer";
const restart = "On server restart";

export const clusterFields: Field[] = [
	{ name: limit, label: "Simultaneous transfers per server", group: "Queue & recovery", kind: "number", min: 1, max: 2,
		help: "Incoming and outgoing transfers count together. At 1 they run in sequence. At 2 they can overlap and share the same server’s processing time. Active transfers finish.",
		applies: "At the next queue check" },
	{ name: "surface_export.transfer_validation_timeout_seconds", label: "Check delayed jobs after", group: "Queue & recovery",
		kind: "number", min: 5, max: 120, unit: "seconds", help: "Check progress after this wait. This does not cancel work or release a platform.",
		applies: "When the controller schedules a new wait" },
	{ name: policy, label: "Platform recovery", group: "Queue & recovery", kind: "policy",
		help: "Plugin history quarantines restored copies that already left. Save game can accept a copy if the last owner confirms it is gone. Unverified duplicates stay protected.",
		applies: "As each server restarts" },
	{ name: "surface_export.transaction_log_detail_entries", label: "Detailed transfer records", group: "Records & downloads", kind: "number",
		min: 10, max: 5000, unit: "transfers", help: "Keep timings and audit evidence. Failures take priority. Older records keep their summary and outcome.", applies: "At the next log trim" },
	{ name: "surface_export.max_storage_size", label: "Stored platform files", group: "Records & downloads", kind: "number", min: 1, unit: "files",
		help: "Retain downloadable exports. Older files over the limit are removed. Transfer history is separate.", applies: "On the next stored export" },
	{ name: "surface_export.passenger_carry_armor", label: "Carry equipped armor", group: "Gateway passengers", kind: "boolean",
		help: "Passengers take their worn armor. When off, it stays on their body on the source server.", applies: passengers },
	{ name: "surface_export.passenger_carry_inventory", label: "Carry inventory", group: "Gateway passengers", kind: "boolean",
		help: "Take inventory, weapons, ammunition and logistic trash. When off, these stay on the source server.", applies: passengers },
];

const copy: Record<string, [string, string, string]> = {
	profile_batches: ["Work & profiling", "Individual batch timings", "Record up to 2,000 batches per job for Performance. Stage totals are measured even when this is off."],
	batch_size: ["Work & profiling", "Entities per batch", "Base number of entities processed together. Some stages scale this amount. It sets no time limit."],
	belt_batch_size: ["Work & profiling", "Belt restoration target", "Target stacks or belt lines per batch on arrival. A whole lane group can exceed the target."],
	belt_capture_budget: ["Work & profiling", "Belt capture budget", "Belts read and cleared per step on the source. The final sweep, clones and file exports run in a single step."],
	show_progress: ["Work & profiling", "Show progress in game", "Show players progress messages for batched imports and exports."],
	belt_trace: ["Diagnostics", "Record belt item positions", "Keep positions after a successful restore. Failed restores already retain this evidence."],
	debug_mode: ["Diagnostics", "Debug mode", "Save comparison files and enable admin tools that can copy items."],
	debug_destination_snapshot: ["Diagnostics", "Full destination snapshot", "Scan the arrival after validation. Requires debug mode and can pause the game."],
};
export const serverFields: Field[] = Object.entries(copy).map(([key, [group, label, help]]) => {
	const setting = INSTANCE_SETTINGS.find(item => item.name === "surface_export." + key)!;
	return { ...setting, group, label, help, applies: restart, unit: key === "belt_batch_size" ? undefined : setting.unit };
});
serverFields.push({ name: PLANETS_FIELD, label: "Available planets", group: "Destinations", kind: "planets",
	help: "The first planet is home for arrivals. An empty list allows every planet with Nauvis as home.", applies: restart });

export const fieldsFor = (target: Target) => target === "cluster" ? clusterFields : serverFields;

export function display(value?: Value): string {
	if (value == null) return "Unknown";
	if (typeof value === "boolean") return value ? "On" : "Off";
	if (value === "save_game") return "Save game";
	if (value === "plugin_history") return "Plugin history";
	if (value === "") return "Every planet";
	return String(value);
}

export function invalid(field: Field, value: Value) {
	if (field.kind !== "number") return value == null;
	return typeof value !== "number" || !Number.isSafeInteger(value) || value < (field.min ?? 1) || value > (field.max ?? Number.MAX_SAFE_INTEGER);
}

export function different(field: Field, saved: Value, running?: Value) {
	if (running == null || saved == null) return false;
	if (field.kind !== "planets") return saved !== running;
	const expected = configuredPlanets(saved), actual = configuredPlanets(running);
	// The running list expands an empty policy to the installed planets.
	return expected.length > 0 && (expected[0] !== actual[0] || expected.length !== actual.length || expected.some(p => !actual.includes(p)));
}

export type Snapshot = { saved: Values; writable: string[] };
export type Draft = Snapshot & { edits: Values; notice?: string; problem?: string; unconfirmed?: boolean };
export const initial = (snapshot: Snapshot): Draft => ({ ...snapshot, edits: {} });

export function edit(draft: Draft, name: string, value: Value): Draft {
	const edits = { ...draft.edits };
	if (value === draft.saved[name]) delete edits[name];
	else edits[name] = value;
	return { ...draft, edits, notice: undefined, problem: undefined };
}

// Never send a reviewed value again after a lost reply without checking what stuck.
export async function saveTarget(draft: Draft, read: () => Promise<Snapshot>, write: (values: Values) => Promise<void>): Promise<Draft> {
	let current: Snapshot;
	try { current = await read(); } catch (error) {
		return { ...draft, problem: "Could not check saved values. " + getErrorMessage(error) };
	}
	const pending: Values = {};
	for (const [key, value] of Object.entries(draft.edits)) {
		if (current.saved[key] === value) continue;
		if (!current.writable.includes(key) || current.saved[key] !== draft.saved[key]) {
			return { ...draft, problem: "Permissions or saved values changed. Discard this draft and review the new values." };
		}
		pending[key] = value;
	}
	if (!Object.keys(pending).length) return { ...initial(current), notice: "Saved values confirmed" };
	if (draft.unconfirmed) return { ...initial(current), edits: pending, problem: "Changes still needed. Review before retrying." };
	let failure: string | undefined;
	try { await write(pending); } catch (error) {
		failure = getErrorMessage(error);
	}
	try { current = await read(); } catch (error) {
		return { ...draft, edits: pending, unconfirmed: true, problem: "Save unconfirmed. Check again before retrying. " + getErrorMessage(error) };
	}
	const remaining = Object.fromEntries(Object.entries(pending).filter(([key, value]) => current.saved[key] !== value));
	if (!Object.keys(remaining).length) return { ...initial(current), notice: "Saved values confirmed" };
	return { ...draft, edits: remaining, problem: failure || "Saved values did not match. Review before retrying." };
}
