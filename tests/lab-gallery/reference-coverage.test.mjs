import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fixture from "./reference-save.json" with { type: "json" };
import witnesses from "./reference-witnesses.json" with { type: "json" };
import signalWitnesses from "./signal-witnesses.json" with { type: "json" };
import { differences } from "./reference-diff.mjs";
import { checkSignals, compareSignals, observeSignals } from "./signal-controls.mjs";
import { digest, reconcile } from "./reference-coverage.mjs";
import { checkItems, earlierReading, unexplained, wrongTimes } from "./reference-controls.mjs";
import { coverageRecord, readReferenceEvidence, snapshotKeys } from "./reference-evidence.mjs";

// Narrow excerpts from verify-zOLWBD original.jsonl. Assert only the paths
// under test here. The same function checks whole samples in runReference.
const readings = () => new Map(witnesses.map(([path, ...row]) => [path, row]));
const inspect = (rows, sample) => reconcile(rows, fixture.engineVersion, sample);
const plant = 'entity["assembling-machine/cryogenic-plant@174.5,-1.5"]';
const progress = plant + ".crafting_progress";
const decider = 'entity["decider-combinator/decider-combinator@62.5,27"].get_control_behavior.parameters';
const speaker = 'entity["programmable-speaker/programmable-speaker@202.5,82.5"]';
const stack = 'entity["container/steel-chest@3.5,-8.5"].get_inventory[1].slot[9]';

// Orders, damaged floor and started science packs were all lost while every comparison passed. Each is read or
// set through a function nobody had asked about. A function of these classes must be called by the reader or on
// a test ship, or have a reason here.
const explained = {
	"The reader gets the same from an attribute, a list or a slot": `
		LuaSurface: get_connected_tiles get_double_hidden_tile get_entities_with_force get_hidden_tile get_tile
		LuaEntity: get_burnt_result_inventory get_connected_rolling_stock get_fluid_box_linked_connection get_fluid_contents
			get_fluid_count get_fuel_inventory get_health_ratio get_infinity_container_filter get_inventory_bar get_inventory_filter
			get_inventory_size_override get_line_item_position get_module_inventory get_output_inventory get_priority_target
			get_signal get_signals get_tooltip_field get_wire_connector is_inventory_filtered to_be_upgraded
		LuaControl: get_item_count get_main_inventory get_requester_point has_items_inside
		LuaTile: get_tile_ghosts has_tile_ghost to_be_deconstructed
		LuaSchedule: get_inside_interrupt get_interrupt get_record get_record_count get_wait_condition get_wait_condition_count
			get_wait_conditions
		LuaInventory: get_contents get_item_count get_item_count_filtered get_item_quality_counts is_empty is_filtered is_full
		LuaItemCommon: get_blueprint_entity_count get_blueprint_entity_tag get_tag get_tag_names is_blueprint_setup
		LuaEquipmentGrid: get_contents get_generator_energy
		LuaTransportLine: get_contents get_item_count get_item_position get_line_item_position
		LuaCircuitNetwork: get_signal
		LuaElectricNetwork: get_accumulators_energy
		LuaElectricSubNetwork: get_accumulators_energy
		LuaLogisticNetwork: get_contents get_item_count get_supply_counts get_supply_points
		LuaLogisticPoint: get_section
		LuaLogisticSections: get_section
		LuaCombinatorControlBehavior: get_signal_last_tick
		LuaDeciderCombinatorControlBehavior: get_condition get_else_output get_output
		LuaConstantCombinatorControlBehavior: get_section
		LuaDisplayPanelControlBehavior: get_record
		LuaWireConnector: is_connected_to`,
	"The test ships set the same through an attribute, a list or a slot": `
		LuaEntity: add_fluid add_fluid_segment_fluid connect_linked_belts copy_settings deplete flip insert_fluid rotate set_fluid
			set_fluid_segment_fluid set_infinity_container_filter set_inventory_bar set_inventory_filter toggle_equipment_movement_bonus
		LuaSchedule: activate_interrupt add_record add_wait_condition change_interrupt change_wait_condition rename_interrupt
			set_inside_interrupt set_interrupts set_records set_stopped set_wait_condition_mode
		LuaItemStack: add_ammo add_durability drain_ammo drain_durability spoil
		LuaEquipmentGrid: move
		LuaTransportLine: insert_at_back
		LuaElectricNetwork: set_accumulators_energy
		LuaElectricSubNetwork: set_accumulators_energy
		LuaDeciderCombinatorControlBehavior: add_condition add_else_output add_output set_condition set_else_output set_output
		LuaDisplayPanelControlBehavior: add_record move_record set_record`,
	"The plugin copies these items whole, as the game's own export string": `
		LuaItemCommon: get_entity_filter get_tile_filter set_blueprint_entity_tag set_blueprint_entity_tags set_blueprint_tiles
			set_mapper set_tag set_tile_filter`,
	"The game works it out from the kind of machine, or it lasts a moment": `
		LuaEntity: can_be_destroyed get_damage_to_be_taken get_electric_input_flow_limit get_electric_output_flow_limit
			get_fluid_box_prototype get_fluid_segment_extent_bounding_box get_fluid_source_fluid get_fluid_source_tile
			get_item_insert_specification get_radius get_signals_changed has_flag inventory_supports_bar inventory_supports_filters
			is_closed is_closing is_connected_to_electric_network is_crafting is_opened is_opening is_registered_for_construction
			is_registered_for_deconstruction is_registered_for_repair is_registered_for_upgrade request_to_close request_to_open
			supports_backer_name start_fading_out
		LuaControl: get_craftable_count get_inventory_name
		LuaInventory: get_insertable_count
		LuaLogisticCell: is_in_construction_range is_in_logistic_range is_neighbour_with
		LuaSpacePlatform: eject_item`,
	"Rails, vehicles, players and creatures do not travel on a ship": `
		LuaSurface: get_segmented_units get_territories get_territory_for_chunk set_multi_command set_territory_for_chunks
		LuaEntity: add_autopilot_destination connect_rolling_stock get_beam_source get_beam_target get_child_signals
			get_connected_rail get_connected_rails get_inbound_signals get_movement get_outbound_signals get_parent_signals
			get_rail_end get_rail_segment_end get_rail_segment_length get_rail_segment_overlaps get_rail_segment_rails
			get_rail_segment_signal get_rail_segment_stop get_spider_legs get_stopped_train get_train_stop_trains
			is_rail_in_same_rail_block_as is_rail_in_same_rail_segment_as register_tree set_beam_source set_beam_target set_driver
			set_movement set_passenger stop_spider
		LuaControl: disable_flashlight enable_flashlight is_cursor_blueprint is_cursor_empty is_flashlight_enabled is_player
			set_driving set_gui_arrow`,
	"Only a mod or the map editor sets it, or it belongs to the world and not to the ship": `
		LuaSurface: add_script_area add_script_position get_chunks get_closest get_default_cover_tile get_map_exchange_string
			get_pollution get_property get_resource_counts get_script_area get_script_areas get_script_position get_script_positions
			get_starting_area_radius get_total_pollution is_chunk_generated pollute request_path request_to_generate_chunks
			set_chunk_generated_status set_default_cover_tile set_double_hidden_tile set_hidden_tile set_pollution set_property
		LuaEntity: add_fluid_box_linked_connection add_market_item set_heat_setting set_infinity_pipe_filter
			set_inventory_size_override set_tooltip_field
		LuaInventory: resize`,
};

test("every game function that reads or sets part of a ship is used here or has a reason", () => {
	const source = name => readFileSync(new URL(name, import.meta.url), "utf8");
	const reader = source("reference-reader.lua");
	const ships = ["reference-settings.lua", "state-cases.lua", "state-cases.mjs"].map(source).join("\n");
	const api = JSON.parse(source("runtime-api.json"));
	const reasons = new Set();
	for (const names of Object.values(explained)) {
		for (const [, owner, list] of names.matchAll(/(Lua\w+):([^:]*?)(?=\s+Lua\w+:|$)/g)) {
			for (const name of list.trim().split(/\s+/)) {
				assert.ok(!reasons.has(owner + "." + name), owner + "." + name + " has two reasons");
				reasons.add(owner + "." + name);
			}
		}
	}
	const used = (text, name) => new RegExp(`[.:"]${name}\\b`).test(text);
	const open = [];
	const classes = new Set([...reasons].map(name => name.split(".")[0]));
	for (const name of ["LuaControlBehavior", "LuaGenericOnOffControlBehavior", "LuaLogisticSection", "LuaBurner", "LuaEquipment"]) classes.add(name);
	for (const cls of api.classes.filter(c => classes.has(c.name))) {
		for (const { name, return_values: returned } of cls.methods) {
			const reads = returned.length && /^(get|is|has|to_be|supports|inventory_supports|can_be)_/.test(name) && !/^get_(or_create|random)_/.test(name);
			const sets = /^(set|order|add|damage|toggle|enable|disable|connect|insert|put|eject|resize|move|change|rename|activate|copy_settings|register|start|stop|request|drain|flip|rotate|deplete|spoil|pollute)(_|$)/.test(name);
			if (!reads && !sets) continue;
			const known = cls.name + "." + name;
			if (!reasons.delete(known) && !used(reads ? reader : ships, name)) open.push(known);
		}
	}
	assert.deepEqual(open, [], "Nothing here would notice if a transfer lost these");
	assert.deepEqual([...reasons], [], "These reasons name no such function");
});

test("the pairwise comparison misses a symmetric omission, the API detects it in each world", () => {
	const original = readings(), arrival = readings();
	assert.deepEqual(original.get(progress), ["value", 0]);
	const missing = rows => inspect(rows).missing.filter(m => m.path === progress);
	assert.deepEqual(missing(original), []);
	arrival.delete(progress);
	assert.equal(differences(original, arrival, row => assert.equal(row.path, progress)).missing, 1);
	original.delete(progress);
	differences(original, arrival, row => assert.fail(row.path));
	for (const rows of [original, arrival]) assert.deepEqual(missing(rows), [{ path: progress, kind: "attribute" }]);
	original.delete(plant + ".object_name");
	assert.deepEqual(missing(original), [{ path: progress, kind: "attribute" }]);
});

test("required members absent in the retained API tables surface without a comparison", () => {
	const rows = readings();
	const paths = [
		decider + ".outputs[1].signal",
		speaker + ".alert_parameters.icon_signal_id",
		speaker + ".parameters.volume_signal_id",
	];
	const gaps = inspect(rows).nested;
	assert.deepEqual(gaps.map(g => g.path), paths);
	assert.ok(gaps.every(g => g.type === "SignalID"));
	for (const path of paths) {
		const parent = path.slice(0, path.lastIndexOf("."));
		rows.set(parent, ["table", rows.get(parent)[1] + 1]);
		rows.set(path, ["table", 0]);
	}
	assert.deepEqual(inspect(rows).nested, []);
	rows.delete(speaker + ".alert_parameters.show_alert");
	const result = inspect(rows);
	assert.ok(result.missing.some(g => g.kind === "table entry count" && g.path === speaker + ".alert_parameters"));
	assert.equal(result.nested[0].path, speaker + ".alert_parameters.show_alert");
	rows.delete(decider + ".outputs[1]");
	assert.ok(inspect(rows).missing.some(g => g.kind === "array entry" && g.path === decider + ".outputs[1]"));
});

// Exact signal readings and narrow row excerpts from verify-SX4o5I. Each
// snapshot carries its own direct evidence. Do not borrow it from another run.
function signalExcerpt(key = "original") {
	const { rows, sample } = structuredClone(signalWitnesses[key]);
	return { rows: new Map(rows.map(([path, ...value]) => [path, value])), sample };
}

test("only a successful direct nil confirms each absent signal on its measured owner", () => {
	const { rows, sample } = signalExcerpt();
	const gaps = inspect(rows).nested;
	assert.equal(gaps.length, 3);
	assert.deepEqual(inspect(rows).confirmedUnset, []);
	const measured = inspect(rows, sample);
	assert.deepEqual(measured.nested, []);
	assert.deepEqual(measured.confirmedUnset.map(({ unit, ...gap }) => gap), gaps);
	assert.equal(measured.requiredMembers, inspect(rows).requiredMembers);
	for (const gap of gaps) {
		const field = gap.path.split(".").at(-1);
		for (const change of [
			s => delete s.direct, s => s.unknown = "failed", s => s.direct = { kind: "unknown", error: "failed" },
			s => s.direct = { kind: "nil", error: "failed" }, s => s.direct.value = false,
			s => s.direct = { kind: "table", value: {} }, s => s.direct = { kind: "value", value: 0 },
			s => delete s.pairs, s => s.pairs.error = "failed", s => s.pairs.present = true,
			s => s.pairs.keys[0] = field, s => s.pairs.keys[0] = "unexpected",
		]) {
			const copy = structuredClone(sample);
			change(copy.signals[field]);
			const result = inspect(rows, copy);
			assert.deepEqual(result.nested, [gap], String(change));
			assert.equal(result.confirmedUnset.length, 2);
		}
	}
	for (const change of [s => s.index++, s => s.surface++, s => delete s.tick,
		s => s.signals.unknown = "failed", s => delete s.signals]) {
		const copy = structuredClone(sample);
		change(copy);
		assert.deepEqual(inspect(rows, copy).nested, gaps);
	}
	sample.signals.speaker++;
	assert.deepEqual(inspect(rows, sample).nested, gaps.slice(1));
});

test("configured signals cannot become confirmed unset through symmetric omission", () => {
	const { rows, sample } = signalExcerpt("signals-configured");
	checkSignals(observeSignals(sample, rows), true, false);
	assert.deepEqual(inspect(rows, sample).confirmedUnset, []);
	assert.deepEqual(inspect(rows, sample).nested, []);
	const gaps = inspect(readings()).nested;
	const conflicting = structuredClone(sample);
	conflicting.signals.signal = signalExcerpt().sample.signals.signal;
	const conflict = inspect(rows, conflicting);
	assert.deepEqual(conflict.confirmedUnset, []);
	assert.ok(conflict.unresolved.some(g => g.path === gaps[0].path));
	for (const { path } of gaps) {
		const parent = path.slice(0, path.lastIndexOf("."));
		for (const suffix of ["", ".type", ".name"]) assert.ok(rows.delete(path + suffix));
		rows.get(parent)[1]--;
	}
	const result = inspect(rows, sample);
	assert.deepEqual(result.nested, gaps);
	assert.deepEqual(result.confirmedUnset, []);
});

test("arrival and resident are checked independently against their measured originals", () => {
	const { rows, sample } = signalExcerpt("signals-configured");
	const original = observeSignals(sample, rows);
	const baseline = { original, arrival: structuredClone(original), twin: structuredClone(original),
		reference: structuredClone(original) };
	function replace(snapshot, field, name) {
		snapshot.signals[field].direct.value.name = name;
		snapshot.signals[field].pairs.value.name = name;
		snapshot.observer[field].name[1] = name;
	}
	for (const snapshot of [baseline.twin, baseline.reference]) replace(snapshot, "signal", "signal-D");
	assert.ok(compareSignals(baseline).every(r => r.status === "preserved"));
	replace(baseline.arrival, "signal", "signal-D");
	replace(baseline.reference, "signal", "signal-A");
	baseline.reference.signals.volume_signal_id.direct = { kind: "unknown", error: "failed" };
	delete baseline.arrival.observer.icon_signal_id;
	assert.deepEqual(compareSignals(baseline).map(r => r.status),
		["changed", "unknown", "preserved", "changed", "preserved", "unknown"]);
	const cleared = signalExcerpt();
	baseline.arrival = observeSignals(cleared.sample, cleared.rows);
	assert.ok(compareSignals(baseline).filter(r => r.after === "arrival").every(r => r.status === "cleared"));
});

test("the direct read for output one cannot waive another output or a missing sibling", () => {
	const { rows, sample } = signalExcerpt();
	const outputs = decider + ".outputs";
	rows.set(outputs, ["table", 2]);
	rows.set(outputs + "[2]", ["table", 0]);
	rows.delete(speaker + ".alert_parameters.show_alert");
	const result = inspect(rows, sample);
	assert.equal(result.confirmedUnset.length, 2);
	assert.deepEqual(result.nested.map(g => g.path), [
		outputs + "[2].signal", speaker + ".alert_parameters.icon_signal_id", speaker + ".alert_parameters.show_alert",
	]);
});

test("item applicability needs positive evidence and preserves rejected reads", () => {
	const rows = readings();
	const before = inspect(rows);
	assert.deepEqual(before.items, { positive: 1, rejectedWithNegativeFlag: 32, unresolved: 0 });
	rows.set(stack + ".ammo", ["unknown", "read failed"]);
	assert.equal(inspect(rows).items.unresolved, 1);
	assert.equal(inspect(rows).unknown, before.unknown + 1);
	rows.set(stack + ".is_ammo", ["unknown", "capability failed"]);
	assert.equal(inspect(rows).items.unresolved, 1);
	rows.set(stack + ".is_ammo", ["value", false]);
	assert.equal(inspect(rows).items.rejectedWithNegativeFlag, 33);
	assert.equal(inspect(rows).unknown, before.unknown + 1);
});

test("inventory lengths require indexed readings and distinguish unknown from empty", () => {
	const inventory = plant + ".get_inventory[1]";
	const rows = readings();
	rows.set(plant + ".get_max_inventory_index", ["value", 1]);
	assert.ok(inspect(rows).missing.some(g => g.path === inventory));
	rows.set(inventory, ["table", 4]);
	rows.set(inventory + ".length", ["value", 1]);
	rows.set(inventory + ".supports_filters", ["value", true]);
	rows.set(inventory + ".supports_bar", ["value", false]);
	const result = inspect(rows);
	for (const field of ["slot[1]", "get_filter[1]"]) {
		assert.ok(result.missing.some(g => g.path === inventory + "." + field));
	}
	rows.set(inventory + ".length", ["unknown", "read failed"]);
	assert.ok(inspect(rows).unresolved.some(g => g.path === inventory + ".length"));
	rows.set(inventory + ".length", ["value", 0]);
	assert.ok(!inspect(rows).unresolved.some(g => g.path === inventory + ".length"));
});

test("empty hands require occupancy checks and expanded objects require identity", () => {
	const rows = readings();
	const hand = 'entity["inserter/burner-inserter@118.5,54.5"].held_stack';
	assert.deepEqual(rows.get(hand + ".valid_for_read"), ["value", false]);
	const handGaps = () => inspect(rows).missing.filter(g => g.path === hand || g.path.startsWith(hand + "."));
	assert.deepEqual(handGaps(), []);
	rows.set(hand + ".valid_for_read", ["value", true]);
	assert.ok(handGaps().some(g => g.path === hand + ".object_name"));
	rows.delete(hand + ".valid_for_read");
	assert.ok(handGaps().some(g => g.path === hand + ".valid_for_read"));
	const control = plant + ".get_control_behavior";
	rows.set(control, ["table", 4]);
	assert.ok(inspect(rows).missing.some(g => g.path === control && g.kind === "expected LuaControlBehavior"));
});

const intact = () => Object.fromEntries(snapshotKeys.map(key => [key, {
	missing: [], items: { unresolved: 0 }, attributes: { expected: 1, missing: 0 },
	unknown: 0, nested: [], confirmedUnset: [], unexplored: [],
}]));

test("coverage requires the pinned API and all six intact readings", () => {
	assert.throws(() => reconcile(readings(), "wrong"), /versions disagree/);
	const source = { head: "test", sourceSha256: "test" };
	const snapshots = intact();
	const report = coverageRecord(source, snapshots);
	assert.equal(report.completeness, "unresolved");
	assert.equal(report.fidelity, "unresolved");
	snapshots.original.missing.push({ path: progress });
	assert.throws(() => coverageRecord(source, snapshots), /original missing observation.*crafting_progress/);
	snapshots.original.missing.pop();
	snapshots.twin.items.unresolved++;
	assert.throws(() => coverageRecord(source, snapshots), /twin has unresolved/);
	delete snapshots.twin;
	assert.throws(() => coverageRecord(source, snapshots), /twin/);
});

// Lives and starting ages from verify-Ct63Hu. That arrival was read 68 ticks after its bacteria ran out.
test("bacteria may arrive as ore only when the elapsed time proves they ran out", () => {
	const { items } = fixture;
	const at = name => { const i = items.present.indexOf(name);
		return `entity["container/steel-chest@${3.5 + Math.floor(i / 48)},-8.5"].get_inventory[1].slot[${i % 48 + 1}]`; };
	const left = { "copper-bacteria": 629, "iron-bacteria": 629, nutrients: 11429, yumako: 213029 };
	const samples = { twin: { tick: 5000 }, original: { tick: 90000 }, reference: { tick: 6122 }, arrival: { tick: 6122 } };
	function sample(tick, aged) {
		const rows = new Map();
		for (const name of items.present) {
			const spent = left[name] !== undefined && left[name] <= aged;
			for (const [key, ...row] of [["name", "value", spent ? name.replace("bacteria", "ore") : name], ["count", "value", 1],
				["quality", "reference", "LuaQualityPrototype[normal]"], ["is_item_with_label", "value", false],
				["spoil_tick", "value", left[name] && !spent ? tick + left[name] - aged : 0],
				["label", ...(name === "blueprint" ? ["value", "reference-layout"] : ["nil"])]]) rows.set(at(name) + "." + key, row);
		}
		return rows;
	}
	const check = (aged, change) => {
		const original = sample(90000, 0), arrival = sample(6122, aged);
		change?.(arrival, original);
		checkItems(arrival, items, earlierReading("arrival", samples, { original }));
	};
	const copper = at("copper-bacteria"), food = at("yumako");
	const turn = (rows, name) => { rows.set(copper + ".name", ["value", name]); rows.set(copper + ".spoil_tick", ["value", 0]); };
	check(613);
	check(697);
	assert.throws(() => check(500, a => turn(a, "copper-ore")), /spoiled early: 629 ticks left, 500 passed/);
	assert.throws(() => check(697, a => turn(a, "iron-ore")), /slot\[16\]/);
	assert.throws(() => check(697, a => turn(a, "spoilage")), /slot\[16\]/);
	assert.throws(() => check(697, a => a.set(copper + ".count", ["value", 0])), /slot\[16\]/);
	assert.throws(() => check(697, a => a.delete(copper + ".name")), /absent or unreadable/);
	assert.throws(() => check(697, a => a.set(food + ".spoil_tick", ["value", 6122 + 213029])), /different times/);
	assert.throws(() => check(697, a => a.set(food + ".name", ["value", "spoilage"])), /slot/);
	assert.throws(() => check(1500), /aged 1500 ticks, the game clock allows 1122/);
	assert.throws(() => check(-200), /aged -200 ticks/);
	assert.throws(() => checkItems(sample(6122, 697), items), /slot\[16\]/, "A first reading has nothing to prove elapsed time");
});

test("every difference on arrival is reported unless a ruling or its own limit explains it", () => {
	const row = (member, path, before, after, more) => ({ member, path, before: before && ["value", before], after: after && ["value", after],
		status: !before ? "added" : !after ? "missing" : "changed", ...more });
	const lost = (rows, rulings = {}) => unexplained(rows, new Map(Object.entries(rulings).map(([k, disposition]) => [k, { disposition }])))
		.map(r => r.path);
	const lamp = row("LuaEntity.color", 'entity["lamp/a"].color', "red", "blue");
	assert.deepEqual(lost([lamp]), [lamp.path], "A setting nobody ruled on has to match");
	assert.deepEqual(lost([lamp], { "LuaEntity.color": "track" }), [lamp.path]);
	assert.deepEqual(lost([lamp], { "LuaEntity.color": "derived" }), []);
	const gone = row("LuaEntity.color", 'entity["lamp/b"].color', "red");
	assert.deepEqual(lost([gone]), [gone.path]);
	const fuel = (path, after) => row("LuaBurner.remaining_burning_fuel", path, 50000, after);
	const arm = 'entity["inserter/burner-inserter@1,1"].burner.remaining_burning_fuel', boiler = 'entity["boiler/boiler@1,1"].burner.remaining_burning_fuel';
	assert.deepEqual(lost([fuel(arm, 36000)]), []);
	assert.deepEqual(lost([fuel(arm, 35999)]), [arm]);
	assert.deepEqual(lost([fuel(boiler, 49999)]), [boiler], "The arm's cost excused another machine");
	const name = after => row("LuaSpacePlatform.name", "platform.name", "Ship", after);
	assert.deepEqual(lost([name("Ship #1")]), []);
	assert.deepEqual(lost([name("Ship #2")]), ["platform.name"]);
	const plant = 'entity["plant/a"].tick_grown';
	assert.deepEqual(lost([row("LuaEntity.tick_grown", plant, 1000, 1500)]), [], "wrongTimes judges a tick, not the comparison");
	assert.deepEqual(lost([row("LuaEntity.tick_grown", plant, 1000)]), [plant]);
	const floor = (before, after) => row("LuaTile.hidden_tile", "tile[1].hidden_tile", before, after);
	assert.deepEqual(lost([floor("tutorial-grid", "empty-space")]), []);
	assert.deepEqual(lost([floor("space-platform-foundation", "empty-space")]), ["tile[1].hidden_tile"]);
	for (const member of ["LuaTile.hidden_tile", "LuaSpacePlatform.name", "LuaItemStack.name", "LuaEntity.energy", "LuaBurner.remaining_burning_fuel"]) {
		assert.deepEqual(lost([row(member, arm, undefined, "new", { seenBeforeTransfer: true })]), [arm], member + " only on arrival");
	}
	const part = (path, before, after) => row("LuaSegmentedUnit.health", path, before, after);
	const tail = 'entity["segment/big-demolisher-tail@1,9"]', unit = 'entity["segment/big-demolisher-tail@1,8"].segmented_unit.health';
	assert.deepEqual(lost([part(tail, 1), part(unit, undefined, 5)]), [], "A part outside the generated map counted as lost");
	assert.deepEqual(lost([part(unit, 6, 5), part('entity["lamp/a"]', 1)]), [unit, 'entity["lamp/a"]']);

	const hidden = row("LuaSpacePlatform.hidden", "platform.hidden", "false", "true"), wind = row("LuaSurface.wind_orientation", "platform.surface.wind", 1, 2);
	const rulings = new Map([["LuaSpacePlatform.hidden", { disposition: "derived" }], ["LuaSurface.wind_orientation", { disposition: "derived", residentDrift: true }]]);
	const both = [hidden, wind, row("LuaEntity.tick_grown", plant, 1000, 1500)];
	assert.deepEqual(unexplained(both, rulings), []);
	assert.deepEqual(unexplained(both, rulings, true).map(r => r.path), ["platform.hidden", plant], "A change to the resident ship was excused");
});

test("a time left may only shrink by what passed on the game's own clock", () => {
	const world = (tick, name) => new Map([["food.name", ["value", name]], ["food.spoil_tick", ["value", tick]],
		["stone.spoil_tick", ["value", 0]], ["plant.tick_grown", ["value", tick]]]);
	const wrong = (tick, name = "raw-fish", was = "raw-fish") =>
		wrongTimes(world(6000, was), world(tick, name), { original: 1000, arrival: 9000, passed: 900 }).map(r => r.path);
	assert.deepEqual(wrong(13500), []);
	const both = ["food.spoil_tick", "plant.tick_grown"];
	assert.deepEqual(wrong(14001), both, "Time was gained");
	assert.deepEqual(wrong(13098), both, "More was lost than passed");
	assert.deepEqual(wrong(6000), both, "The other game's tick was copied");
	assert.deepEqual(wrong(0, "copper-ore", "copper-bacteria"), ["plant.tick_grown"], "Bacteria that ran out have no time left");
	assert.deepEqual(wrong(0), both);
});

// A small built record. Each change is made alone and undone, so only that change can cause its refusal.
test("same-save evidence is refused when it is missing, edited or from another run", t => {
	const dir = mkdtempSync(join(tmpdir(), "gallery-evidence-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "reference");
	mkdirSync(join(root, "collision"), { recursive: true });
	const source = { head: "test", sourceSha256: "test" };
	const { rows, sample } = signalExcerpt();
	const samples = {}, snapshots = intact(), files = {};
	for (const [i, key] of snapshotKeys.entries()) {
		samples[key] = key === "original" ? sample : { tick: i, surface: 1, index: 1 };
		const { tick, surface, index } = samples[key];
		Object.assign(snapshots[key], { tick, surface, index, sha256: digest(key) });
		files[key + ".jsonl"] = key;
	}
	snapshots.original.confirmedUnset = inspect(rows, sample).confirmedUnset;
	const report = coverageRecord(source, snapshots);
	const saved = { engineVersion: fixture.engineVersion, sha256: fixture.sha256 };
	const first = { ...saved, distinctResidentTags: true };
	for (const name of ["drift", "tags", "ownership", "collision/startup", "collision/comparison", "collision/import"]) files[name + ".json"] = {};
	Object.assign(files, { "fixture.json": first, "collision/fixture.json": saved, "comparison.json": { complete: true },
		"unexplained.json": { arrival: [], resident: [], kept: ["LuaEntity.color"] },
		"samples.json": samples, "coverage.json": report });
	const put = (file, data) => writeFileSync(join(root, file), typeof data === "string" ? data : JSON.stringify(data));
	for (const [file, data] of Object.entries(files)) put(file, data);
	const read = (hash, pin = fixture.engineVersion, revision = source) => readReferenceEvidence(dir, pin, revision, hash);
	const { sha256, verification, kept } = read();
	assert.deepEqual(kept, ["LuaEntity.color"]);
	assert.equal(verification, "unknown", "An intact record without tag readings is not a pass");
	assert.throws(() => read(sha256, "wrong"), /Missing or incomplete same-save measurements/);
	assert.throws(() => read(sha256, undefined, { ...source, sourceSha256: "other" }), /another revision/);
	const unproven = structuredClone(samples);
	delete unproven.original.signals.signal.direct;
	for (const [file, change, refusal] of [
		["coverage.json", undefined, /coverage\.json/],
		["coverage.json", { ...report, fidelity: "passed" }, /Incompatible coverage record/],
		["coverage.json", JSON.stringify(report, null, 2), /Reference evidence changed/],
		["samples.json", unproven, /original lacks a direct nil read/],
		["samples.json", { ...samples, arrival: { ...samples.arrival, tick: 99 } }, { actual: [samples.arrival.tick, 1, 1], expected: [99, 1, 1] }],
		["original.jsonl", "", /original readings changed/],
		["arrival.jsonl", undefined, /arrival\.jsonl/],
		["fixture.json", { ...first, sha256: "other" }, /Missing or incomplete same-save measurements/],
		["tags.json", { edited: true }, /Reference evidence changed/],
		["unexplained.json", { arrival: [], resident: [], kept: ["LuaEntity.color", "LuaEntity.health"] }, /Reference evidence changed/],
		["unexplained.json", { arrival: [], resident: [{}], kept: ["LuaEntity.color"] }, /Settings changed or none were tried/],
	]) {
		if (change === undefined) rmSync(join(root, file));
		else put(file, change);
		assert.throws(() => read(sha256), refusal, file);
		put(file, files[file]);
		assert.equal(read(sha256).sha256, sha256);
	}
});
