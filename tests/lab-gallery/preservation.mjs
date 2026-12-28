import manifest from "./manifest.json" with { type: "json" };

// Origins are stable Git coordinates. Historical expectations never count as a current execution.
const historical = {
	scalar: {
		pickup_from_left_lane: [351, "Keep left pickup off on a bulk inserter"],
		pickup_from_right_lane: [355, "Keep right pickup off on a bulk inserter"],
		loader_filter_mode: [359, "Keep blacklist mode on both loader sizes"],
		send_to_orbit_automatically: [382, "Keep the toggled silo launch setting"],
		use_transitional_requests: [388, "Keep the toggled silo request setting"],
		name_tag: [400, "Keep wall and loader labels"],
		override_logistic_mode: [479, "Keep buffer mode on an infinity chest"],
		saved_request_from_buffers: [500, "Keep the toggled buffer setting"],
		saved_set_requests: [505, "Keep the toggled circuit request setting"],
	},
	conditional: {
		storage_filter: [367, "Keep the rare iron plate storage filter"],
		valve_threshold_override: [377, "Keep the 0.25 valve override"],
		result_quality: [422, "Keep rare quality during a blocked craft"],
		display_panel_icon: [453, "Keep the iron plate signal and quality"],
		alert_parameters: [458, "Keep the speaker message, visibility and icon"],
		custom_status: [468, "Keep the yellow status and localized label"],
		character_corpse_death_cause: [542, "Keep the localized death cause"],
	},
	inventory: {
		saved_request_filters: [484, "Keep trash enabled, multiplier 2 and request for 42 iron plates"],
		saved_storage_filters: [492, "Keep trash disabled, multiplier 3 and filter for 7 copper plates"],
		entity_color: [587, "Keep the packed spider vehicle RGBA color"],
		entity_enable_logistics_while_moving: [592, "Keep mobile logistics off on the packed vehicle"],
		entity_logistics_enabled: [598, "Keep logistics off on the packed vehicle"],
		entity_request_from_buffers: [603, "Keep buffer requests off on the packed vehicle"],
		entity_logistic_sections: [803, "Keep two packed sections with multipliers 3 and 7"],
	},
	relationship: {
		linked_belt_type: [510, "Keep the output role without rotating the belt"],
		link_id: [525, "Keep linked chest ID 4242"],
		last_user: [529, "Keep the player name with the same roster on both games"],
		proxy_target_entity: [579, "Reconnect the proxy to the same target by name and location"],
		proxy_target_inventory: [579, "Keep the chosen inventory of a proxy, also while nothing is linked"],
	},
	time: {
		tick_grown: [408, "Preserve remaining growth ticks relative to the new clock"],
		character_corpse_tick_of_death: [548, "Preserve elapsed death ticks relative to the new clock"],
	},
	applicability: {
		loader_belt_stack_size_override: [817, "Check for a loader with adjustable belt stack size"],
		mining_drill_filter_mode: [828, "Check for a mining drill with filter slots"],
	},
};

export const history = Object.entries(historical).flatMap(([group, entries]) =>
	Object.entries(entries).map(([name, [line, rule]]) => ({
		property: (name.startsWith("entity_") ? "LuaItemStack." : "LuaEntity.") + name,
		group, rule, origin: "aa7df42d:tests/integration/config-attrs/case.mjs:" + line,
	})));

const additional = [
	["LuaEntity.item_requests", "83e6d8de:tests/integration/ghost-item-requests/run-tests.mjs", "Keep both ghosts' requested modules, qualities, counts and plan lengths, and ten plates requested on the target chest. Checked after arrival", "entity-handlers → deserializer"],
	["LuaEntity.item_requests / refusal", "tests/lab-gallery/ghost-fault.lua", "Losing either ghost's requests alone must preserve the unlocked original and discard the copy", "validators/entity-flags"],
	["LuaEntity.ghost_name / settings", "tests/lab-gallery/state-cases.lua", "Keep every setting the game would put in a blueprint of an unbuilt machine, and an inserter's lanes. Measured on eleven ghosts", "ghost-settings"],
	["LuaEntity.ghost_name / settings refusal", "tests/lab-gallery/ghost-fault.lua", "Another recipe on one of the copy's ghosts must refuse the transfer and leave the original unlocked", "validators/ship-settings"],
	["LuaLogisticSection.filters", "coverage-triage.json / 2026-12-22", "Keep every hand-set hub request with its slot, amounts, sources and minimum delivery, and the item, quality and amount of each automatic request, on a platform that has travelled. Keep a constant combinator's signals. Join a named list the destination already has", "connection-scanner → deserializer"],
	["LuaLogisticSection.filters / refusal", "tests/lab-gallery/ghost-fault.lua", "One raised amount in the hub's requests or a combinator's signals must refuse the transfer, leave the original unlocked and leave no new list behind", "validators/logistic-requests"],
	["LuaEntity.energy", "coverage-triage.json / 2026-12-21", "Release every accumulator with exactly the charge its original held, whatever it gains or loses while the copy is prepared and held", "entity-handlers → import-completion → destination-hold"],
	["LuaEntity.energy / refusal", "tests/lab-gallery/ghost-fault.lua", "One joule less on the copy must refuse the transfer and leave the original charged and unlocked", "validators/entity-flags"],
	["LuaEntity.backer_name", "coverage-triage.json / 2026-12-22", "Keep the name of every lab, radar, roboport, locomotive and train stop. Measured on a lab and a radar", "entity-scanner → deserializer"],
	["LuaEntity.backer_name / refusal", "tests/lab-gallery/ghost-fault.lua", "Another name on the copy's lab must refuse the transfer and leave the original unlocked", "validators/entity-flags"],
	["LuaSpacePlatform.name", "coverage-triage.json / 2026-12-22", "Keep the platform's name. Add a number only while another platform on the destination has it", "import-pipeline"],
	["LuaSpacePlatform.name / refusal", "tests/lab-gallery/ghost-fault.lua", "A number the copy did not need must refuse the transfer and leave the original unlocked", "validators/entity-flags"],
	["LuaArithmeticCombinatorControlBehavior.parameters", "coverage-triage.json / 2026-12-22", "Keep both combinators' signals, constants, networks and operations, positive and negative", "connection-scanner → deserializer"],
	["LuaArithmeticCombinatorControlBehavior.parameters / refusal", "tests/lab-gallery/ghost-fault.lua", "One changed constant on the copy must refuse the transfer and leave the original unlocked", "validators/ship-settings"],
	["LuaBurner.remaining_burning_fuel", "coverage-triage.json / 2026-12-22", "Keep the fuel item, its remaining energy and the burner's heat. Restore heat once modules are in, while the beacons that ran on the original run, and again on release or unlock. Give an empty burner inserter no free wood", "entity-handlers → deserializer"],
	["LuaBurner.remaining_burning_fuel / refusal", "tests/lab-gallery/ghost-fault.lua", "One joule less of burning coal on the copy must refuse the transfer and leave the original unlocked", "validators/entity-flags"],
	["LuaEntity.temperature", "coverage-triage.json / 2026-12-24", "Keep the heat of a reactor and its pipes as it was in one tick, however long the ship takes to read, and put it back when the copy goes live", "export-pipeline → import-completion → destination-hold"],
	["LuaEntity.temperature / refusal", "tests/lab-gallery/ghost-fault.lua", "A heat pipe one degree colder on the copy must refuse the transfer and leave the original unlocked", "validators/entity-flags"],
	["LuaEntity.position", "tests/lab-gallery/findings.md / Positions", "Put every machine and item exactly where the original stood. A wagon may be up to a quarter of a tile off, because the game sets it on the rail", "entity-scanner → entity_creation"],
	["LuaEntity.position / refusal", "tests/lab-gallery/state-cases.mjs", "An item 1/256 of a tile off on the copy must refuse the transfer and leave the original unlocked", "import_phases/entity_creation"],
	["LuaEntity.last_user / different roster", "aa7df42d:tests/integration/config-attrs/case.mjs:1579", "Resolve the name across player indexes and leave an absent player unattributed", "deserializer"],
	["LuaEntity.artillery_auto_targeting", "aa7df42d:tests/integration/config-attrs/case.mjs:394", "Keep the toggled artillery targeting setting", "entity-handlers"],
	["LuaEntity.display_panel_text / always_show / show_in_chart", "aa7df42d:tests/integration/config-attrs/case.mjs:437", "Keep the label and both visibility toggles", "review applicability"],
	["defines.inventory.character_corpse", "aa7df42d:tests/integration/config-attrs/case.mjs:563", "Keep 123 iron plates in 25 inventory slots", "inventory-scanner"],
	["LuaEntity.power_switch_state", "aa7df42d:tests/integration/config-attrs/case.mjs:609", "Keep switch state and switched copper links", "connection-scanner"],
	["LuaEntity.vehicle_automatic_targeting_parameters", "aa7df42d:tests/integration/config-attrs/case.mjs:789", "Keep both vehicle targeting settings", "entity-handlers"],
	["LuaItemStack.ammo", "requirements.json / sourceChest", "Keep 7 and 3 rounds in slots 47 and 48, even if totals match", "inventory-scanner"],
	["LuaItemStack.export_stack", "aa7df42d:tests/integration/inventory-item-state/case.mjs:162", "Keep blueprint layout, labels and two book pages with zero declined imports", "inventory-scanner"],
	["LuaItemStack.durability", "manifest.json / omnibus-adversarial-inventory", "Keep partial repair pack durability", "inventory-scanner"],
	["LuaItemStack.get_entity_filter", "manifest.json / omnibus-adversarial-inventory", "Keep a steel chest filter on the disposable planner. The saved planner has no filters", "inventory-scanner"],
	["LuaInventory.get_filter", "module/export_scanners/connection-scanner.lua", "Keep inventory filters where supported", "connection-scanner"],
	["LuaInventory.get_bar", "module/export_scanners/entity-handlers.lua", "Keep restricted slots where supported", "entity-handlers"],
	["LuaEntity.get_wire_connectors", "aa7df42d:tests/integration/config-attrs/case.mjs", "Keep deliberate copper connections and absences across real poles and ghosts", "connection-scanner"],
	["LuaEntity.get_wire_connectors / refusal", "tests/lab-gallery/ghost-fault.lua", "One wire missing on the copy must refuse the transfer and leave the original unlocked", "validators/ship-settings"],
	["LuaEntity.health / refusal", "tests/lab-gallery/ghost-fault.lua", "A repaired wall on the copy must refuse the transfer and leave the original damaged and unlocked", "validators/entity-flags"],
	["LuaEntity.direction", "aa7df42d:tests/integration/config-attrs/case.mjs:510", "Keep linked belt direction after restoring the output role", "entity-scanner"],
	["Dump slots", "module/core/import-completion.lua", "Exclude only documented leftovers that no machine slot could accept", "strict validation"],
	["Force bonuses", "manifest.json / force-bonus-held", "Fill an inserter hand without changing the destination's research", "active-state restoration"],
	["Unlocked places / refusal", "tests/lab-gallery/recovery.lua", "A ship sent to a place that is locked there must be refused before a copy exists, stay unlocked at home and leave the destination's unlocked places as they were", "import-pipeline"],
	["Passengers", "docs/admins/passenger-transfer.md", "Transfer passengers and their equipment via the passenger workflow", "passenger transfer"],
];

// One row per expectation. A production path, applicability screen, or local pad check is
// insufficient to prove the historical transfer (even for the same API member).
export function preservationInventory(properties, results = new Map()) {
	const byName = new Map(properties.map(r => [r.class + "." + r.attribute, r]));
	const rows = history.map(({ property, group, rule, origin }) => {
		const row = byName.get(property);
		const capture = property.startsWith("LuaItemStack.") ? "inventory-scanner" :
			["custom_status", "name_tag", "last_user"].includes(row?.attribute) ? "entity-scanner" : "entity-handlers";
		return { property, group, rule, origin, implementation: row?.api === "writable"
			? capture + " → deserializer" : "review API", decision: row?.disposition ?? "review decision" };
	});
	for (const row of properties.filter(r => r.original)) {
		rows.push({ group: "reclassified", property: row.class + "." + row.attribute,
			decision: row.original.disposition + " → " + (row.disposition ?? "open"),
			origin: "coverage-triage.json / " + row.original.revision, rule: row.reason, implementation: row.implementation });
	}
	for (const [property, origin, rule, implementation] of additional) {
		rows.push({ property, origin, rule, implementation, group: "existing behavior",
			decision: byName.get(property)?.disposition ?? "see origin" });
	}
	for (const f of manifest.fixtures) {
		rows.push({ property: f.id, origin: "manifest.json / " + f.id, group: "Gallery",
			rule: f.invariant ?? f.purpose,
			decision: f.runnerExcluded ? "excluded from board" : "fixture",
			implementation: f.lifecycle?.act !== "transfer" ? "local check" :
				(f.lifecycle.expect ?? "success") === "success" ? "two-game transfer" : "two-game refusal" });
	}
	return rows.map(row => ({ ...row, verification: results.get(row.group + "/" + row.property) ?? "unknown" }));
}

export function inventoryTable(rows) {
	const cell = value => String(value ?? "unknown").replaceAll("|", "\\|").replace(/\s+/g, " ");
	return ["## Preservation inventory", "",
		"Paths identify implementations to inspect. Verification applies only to the specific case. Historical decisions retain their recorded reasons.", "",
		"| Group | Requirement | Expected behavior | Origin | Decision | Implementation | Verification |",
		"|---|---|---|---|---|---|---|",
		...rows.map(r => "| " + [r.group, r.property, r.rule, r.origin, r.decision, r.implementation, r.verification]
			.map(cell).join(" | ") + " |"), ""];
}
