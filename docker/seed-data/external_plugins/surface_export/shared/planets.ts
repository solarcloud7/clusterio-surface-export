export type PrototypeLike = { name: string; type: string };

export function selectPlanetNames(buckets: Iterable<Iterable<PrototypeLike>>): string[] {
	const names = new Set<string>();
	for (const bucket of buckets) {
		for (const entry of bucket) {
			if (entry && entry.type === "planet") {
				names.add(entry.name);
			}
		}
	}
	return [...names].sort((a, b) => a.localeCompare(b));
}

export function planetList(value: unknown): string[] {
	return typeof value === "string" ? value.split(",").map(name => name.trim()).filter(Boolean) : [];
}

export const PLANETS_SETTING = "surface_export.planets";

export function configuredPlanets(value: unknown): string[] {
	return [...new Set(planetList(value))];
}

export const MAX_APPLIED_PLANETS = 1000;
export const APPLIED_PLANETS_SCHEMA = {
	type: "array", minItems: 1, maxItems: MAX_APPLIED_PLANETS, uniqueItems: true, items: { type: "string", minLength: 1 },
} as const;

export function appliedPlanetList(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_APPLIED_PLANETS) return null;
	if (!value.every(name => typeof name === "string" && name !== "") || new Set(value).size !== value.length) return null;
	return [...value] as string[];
}

export type SpaceConnectionLike = { from?: unknown; to?: unknown };

export function selectNavigableLocationNames(connections: Iterable<SpaceConnectionLike>): string[] {
	const names = new Set<string>();
	for (const connection of connections) {
		for (const end of [connection?.from, connection?.to]) {
			if (typeof end === "string" && end) {
				names.add(end);
			}
		}
	}
	return [...names].sort((a, b) => a.localeCompare(b));
}
