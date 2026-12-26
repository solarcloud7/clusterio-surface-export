import { INSTANCE_SETTINGS, PLANETS_FIELD, instanceSettingProblem } from "./instance-settings.js";
import { appliedPlanetList } from "./planets.js";

export type SettingsScope = "instance" | "passengers";
export interface RunningSettings {
	instanceId: number;
	epoch: string;
	values: Record<string, number | boolean | string>;
}

// Treat a partial reply field by field. Neither a missing switch nor a missing
// number is evidence for its default. Only the requested scope leaves the game.
export function readSettings(raw: string, instanceId: number, epoch: string, scope: SettingsScope): RunningSettings {
	const record = JSON.parse(raw);
	if (!epoch || record?.epoch !== epoch) throw new Error("No settings for this startup");
	const values: RunningSettings["values"] = {};
	if (scope === "passengers") {
		for (const key of ["passenger_carry_armor", "passenger_carry_inventory"]) {
			if (typeof record[key] === "boolean") values["surface_export." + key] = record[key];
		}
	} else {
		const planets = appliedPlanetList(record.planets);
		if (planets) values[PLANETS_FIELD] = planets.join(",");
		if (record.configured === true) {
			for (const setting of INSTANCE_SETTINGS) {
				const value = record[setting.name.slice("surface_export.".length)];
				if (!instanceSettingProblem(setting, value)) values[setting.name] = value;
			}
		}
	}
	return { instanceId, epoch, values };
}
