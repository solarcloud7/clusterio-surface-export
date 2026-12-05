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

export function selectStarMapPlanets(planets: readonly string[], navigable: readonly string[] | null): string[] {
	if (!navigable) {
		return [...planets];
	}
	const reachable = new Set(navigable);
	return planets.filter(name => reachable.has(name));
}

export function planetList(value: unknown): string[] {
	return typeof value === "string" ? value.split(",").map(name => name.trim()).filter(Boolean) : [];
}

export interface PlanetSettings {
	defaultPlanet: string;
	disabledPlanets: string[];
	enabledPlanets: string[];
}

export function planetSettings(planets: unknown, defaultPlanet: unknown, disabledPlanets: unknown): PlanetSettings {
	const enabledPlanets = [...new Set(planetList(planets))];
	if (enabledPlanets.length) {
		return { defaultPlanet: enabledPlanets[0], disabledPlanets: [], enabledPlanets };
	}
	return { defaultPlanet: String(defaultPlanet ?? "nauvis").trim(), disabledPlanets: planetList(disabledPlanets), enabledPlanets };
}

export function listedPlanets(settings: PlanetSettings): string[] {
	return settings.enabledPlanets.length ? settings.enabledPlanets : [settings.defaultPlanet];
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
