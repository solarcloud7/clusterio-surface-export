// Expectations come from the full runtime API, independently of reference-api.lua
// and the exporter. Object paths count observations, not unique physical objects.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { directUnsetSignals } from "./signal-controls.mjs";

export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export const apiHash = "cdc304ef7c3c68da6833b23d976652ba5b8411c07c2f657c689b0b8e459b70e4";
let schema;

function runtime(pin) {
	if (!schema) {
		const raw = readFileSync(new URL("runtime-api.json", import.meta.url));
		assert.equal(digest(raw), apiHash, "Unexpected full runtime API");
		const api = JSON.parse(raw);
		const classes = new Map();
		for (const cls of api.classes) {
			const attrs = new Map(), methods = new Map();
			for (let base = cls; base; base = api.classes.find(c => c.name === base.parent)) {
				for (const a of base.attributes) if (!attrs.has(a.name)) attrs.set(a.name, a);
				for (const m of base.methods) if (!methods.has(m.name)) methods.set(m.name, m);
			}
			classes.set(cls.name, { attrs: [...attrs.values()].filter(a => a.read_type), methods });
		}
		schema = { pin: api.application_version, classes, concepts: new Map(api.concepts.map(c => [c.name, c.type])) };
	}
	assert.equal(pin, schema.pin, "Reference and full runtime API versions disagree");
	return schema;
}

// A discovery list only. A return value never authorizes invoking a method.
function candidates(methods) {
	return [...methods.values()].filter(m => m.return_values.length &&
		/^(get_|is_|has_|to_be_|supports_|inventory_supports_)/.test(m.name) &&
		!m.name.startsWith("get_or_create") && m.name !== "get_random_chunk");
}

const flags = {
	AmmoItem: "is_ammo", BlueprintBookItem: "is_blueprint_book", BlueprintItem: "is_blueprint",
	DeconstructionItem: "is_deconstruction_item", UpgradeItem: "is_upgrade_item",
	ItemWithEntityData: "is_item_with_entity_data", ItemWithLabel: "is_item_with_label",
	ItemWithTags: "is_item_with_tags", Tool: "is_tool",
};

export function reconcile(rows, pin, sample) {
	const { classes, concepts } = runtime(pin);
	const objects = new Map(), observedMethods = new Set(), children = new Map(), connectors = new Map();
	const missing = [], unresolved = [], nested = [], confirmedUnset = [], indexed = {};
	const attributes = { expected: 0, missing: 0, unknown: 0 };
	const items = { positive: 0, rejectedWithNegativeFlag: 0, unresolved: 0 };
	const counts = { entity: 0, tile: 0 }, entities = {};
	let unknown = 0, requiredMembers = 0;
	const value = path => rows.get(path)?.[0] === "value" ? rows.get(path)[1] : undefined;
	const unset = directUnsetSignals(sample);
	function absentMember(parent, path, concept, type) {
		const member = { path, concept, type };
		const proof = type === "SignalID" && unset.get(path);
		if (proof && Number.isSafeInteger(sample.index) && Number.isSafeInteger(sample.surface) &&
			value("platform.index") === sample.index && value("platform.surface.index") === sample.surface &&
			value(proof.entity + ".unit_number") === proof.unit &&
			rows.get(parent)[1] === proof.keys.length && children.get(parent) === proof.keys.length &&
			proof.keys.every(key => rows.has(parent + "." + key)) &&
			!["type", "name", "quality"].some(key => rows.has(path + "." + key))) {
			confirmedUnset.push({ ...member, unit: proof.unit });
		} else nested.push(member);
	}
	function expect(path, kind) {
		const row = rows.get(path);
		if (!row) missing.push({ path, kind });
		return row;
	}
	function problem(path, reason) { unresolved.push({ path, reason }); }
	function object(path, type) {
		if (!classes.has(type)) return problem(path, "Unrecognized class " + type);
		objects.set(path, type);
	}
	// Derive roots from the census as well as object_name. Losing the identity
	// field must not silently remove all requirements for that object.
	object("platform", "LuaSpacePlatform");
	object("platform.surface", "LuaSurface");
	for (const [path, [status, raw]] of rows) {
		if (status === "unknown") {
			unknown++;
			if (raw.startsWith("no pinned class ")) problem(path, raw);
		}
		const suffix = /(?:\.[a-zA-Z_]\w*|\[(?:[^"\]]+|"(?:[^"\\]|\\.)*")\])$/.exec(path);
		if (suffix) {
			const parent = path.slice(0, suffix.index);
			if (rows.get(parent)?.[0] === "table") children.set(parent, (children.get(parent) ?? 0) + 1);
			if (parent.endsWith(".get_wire_connectors")) {
				if (!connectors.has(parent)) connectors.set(parent, []);
				connectors.get(parent).push(path);
			}
		}
		if (status === "reference" && /^(entity\[|tile\[|platform\.)/.test(raw)) expect(raw, "reference target");
		if (status === "table" && /^(entity\["(?:[^"\\]|\\.)+"\]|tile\[[^\]]+\])$/.test(path)) {
			const entity = path.startsWith("entity[");
			counts[entity ? "entity" : "tile"]++;
			object(path, entity ? "LuaEntity" : "LuaTile");
			if (entity) {
				const name = value(path + ".name");
				entities[name] = (entities[name] ?? 0) + 1;
			}
		}
		if (path.endsWith(".object_name") && status === "value" && classes.has(raw) &&
			!/\.(?:tags\.|get_blueprint_entity_tags\[)/.test(path)) {
			const parent = path.slice(0, -12);
			if (!objects.has(parent)) object(parent, raw);
		}
	}
	for (const key of ["entity", "tile"]) {
		const census = expect(key, "census");
		if (census && (census[0] !== "table" || counts[key] !== census[1] || !counts[key])) {
			missing.push({ path: key, kind: "inconsistent census" });
		}
	}

	// Lua's table enumeration cannot report absent keys. Inspect the required
	// fields of unambiguous structures independently of the keys returned.
	function structure(path, type, label) {
		if (rows.get(path)?.[0] !== "table") return;
		if (typeof type === "string") {
			if (type === "LuaItemStack") stack(path);
			else if (classes.has(type) && !objects.has(path)) missing.push({ path, kind: "expected " + type });
			else if (concepts.has(type)) structure(path, concepts.get(type), type);
			return;
		}
		if (type.complex_type === "union") {
			const choices = type.options.map(t => concepts.get(t) ?? t)
				.filter(t => ["array", "table"].includes(t.complex_type));
			if (choices.length === 1 && !type.options.some(t => classes.has(t))) structure(path, choices[0], label);
			else problem(path, "Unresolved union " + label);
		} else if (type.complex_type === "array") {
			const n = rows.get(path)[1];
			if (n > rows.size) return missing.push({ path, kind: "invalid array length" });
			for (let i = 1; i <= n; i++) {
				const child = path + "[" + i + "]";
				if (expect(child, "array entry")) structure(child, type.value, label);
			}
		} else if (type.complex_type === "table") {
			if ((children.get(path) ?? 0) !== rows.get(path)[1]) missing.push({ path, kind: "table entry count" });
			for (const field of type.parameters) {
				const child = path + "." + field.name;
				if (!field.optional) {
					requiredMembers++;
					if (!rows.has(child)) absentMember(path, child, label, field.type);
					else if (unset.has(child)) problem(child, "Direct nil contradicts an observed member");
				}
				if (rows.has(child)) structure(child, field.type, label);
			}
		}
	}

	function capability(path, attr, row) {
		if (!attr.subclasses?.length) return;
		const checks = attr.subclasses.map(s => flags[s] && value(path + "." + flags[s]));
		if (checks.includes(true)) {
			items.positive++;
			if (row && row[0] !== "unknown") return;
		} else if (checks.every(v => v === false) && row?.[0] === "unknown") {
			items.rejectedWithNegativeFlag++;
			return;
		}
		items.unresolved++;
		problem(path + "." + attr.name, "Item capability or reading unresolved");
	}

	// An empty hand or inventory slot has no item attributes, including object_name.
	function stack(path) {
		expect(path + ".valid", "stack validity");
		expect(path + ".valid_for_read", "stack occupancy");
		const occupied = value(path + ".valid_for_read");
		if (occupied === true) object(path, "LuaItemStack");
		else if (occupied !== false) problem(path, "Unknown slot occupancy");
		else objects.delete(path);
	}
	function index(group, path, type) {
		indexed[group] = (indexed[group] ?? 0) + 1;
		const row = expect(path, group);
		if (!row) return;
		if (row[0] === "unknown") problem(path, "Unreadable " + group);
		if (type === "LuaItemStack") stack(path);
		else if (type && row[0] === "table") object(path, type);
	}
	function sequence(path, bound, fields, type) {
		const key = path + "." + bound;
		if (!expect(key, "cardinality")) return;
		const n = value(key);
		if (!Number.isSafeInteger(n) || n < 0 || n > rows.size) {
			problem(key, "Unknown cardinality");
			return;
		}
		for (let i = 1; i <= n; i++) {
			for (const field of fields) {
				const query = path + "." + field + "[" + i + "]";
				index(bound === "length" && field === "get_filter" ? "slot_filter" : field, query, type);
				if (field === "has_fluid_segment" && value(query) === true) {
					for (const suffix of ["id", "capacity", "fluid", "filter"]) {
						index("segment_" + suffix, path + ".get_fluid_segment_" + suffix + "[" + i + "]");
					}
				}
			}
		}
	}

	for (const [path, cls] of objects) {
		const { attrs } = classes.get(cls);
		if (value(path + ".object_name") !== cls) missing.push({ path, kind: "expected " + cls });
		for (const attr of attrs) {
			const key = path + "." + attr.name;
			const row = expect(key, "attribute");
			attributes.expected++;
			if (!row) attributes.missing++;
			if (row?.[0] === "unknown") attributes.unknown++;
			if (cls === "LuaItem" || cls === "LuaItemStack") capability(path, attr, row);
			if (row?.[0] === "table") structure(key, attr.read_type, attr.name);
		}
		if (cls === "LuaEntity") {
			for (const name of ["get_control_behavior", "get_wire_connectors", "get_logistic_point",
				"get_logistic_sections", "get_infinity_pipe_filter", "get_driver", "get_passenger", "get_cargo_bays",
				"get_beacons", "get_beacon_effect_receivers", "get_heat_setting", "get_market_items"]) {
				expect(path + "." + name, "entity query");
			}
			for (const [name, field] of [["get_recipe", "recipe"], ["get_upgrade_target", "target"]]) {
				const key = path + "." + name;
				if (!rows.has(key)) {
					if (expect(key + "." + field, name)) observedMethods.add(cls + "." + name);
					expect(key + ".quality", name);
				}
			}
			sequence(path, "get_max_inventory_index", ["get_inventory"], "LuaInventory");
			sequence(path, "filter_slot_count", ["get_filter"]);
			if (value(path + ".fluids_count") > 0) expect(path + ".get_fluid_box_linked_connections", "fluid connections");
			const wires = path + ".get_wire_connectors";
			if (rows.get(wires)?.[0] === "table" && (children.get(wires) ?? 0) !== rows.get(wires)[1]) {
				missing.push({ path: wires, kind: "connector count" });
			}
			for (const connector of connectors.get(wires) ?? []) index("connector", connector, "LuaWireConnector");
			sequence(path, "fluids_count", ["get_fluid", "get_fluid_capacity", "get_fluid_filter",
				"get_fluid_box_pipe_connections", "get_fluid_box_neighbours", "has_fluid_segment"]);
			sequence(path, "get_max_transport_line_index", ["get_transport_line"], "LuaTransportLine");
		} else if (cls === "LuaWireConnector") {
			const id = value(path + ".wire_connector_id");
			if (Number.isInteger(id)) index("circuit_network",
				path.split(".get_wire_connectors[")[0] + ".get_circuit_network[" + id + "]");
		} else if (cls === "LuaInventory") {
			sequence(path, "length", ["slot"], "LuaItemStack");
			for (const field of ["supports_filters", "supports_bar"]) {
				const key = path + "." + field;
				if (expect(key, "inventory capability") && typeof value(key) !== "boolean") problem(key, "Unknown capability");
			}
			if (value(path + ".supports_filters")) sequence(path, "length", ["get_filter"]);
			if (value(path + ".supports_bar")) index("bar", path + ".get_bar");
		} else if (cls === "LuaLogisticSection") sequence(path, "filters_count", ["get_slot"]);
		else if (cls === "LuaSchedule") {
			sequence(path, "interrupt_count", ["get_interrupts"]);
			expect(path + ".get_records", "schedule records");
			expect(path + ".get_interrupts", "schedule interrupts");
		} else if (cls === "LuaSpacePlatform") expect(path + ".get_schedule", "full schedule");
		else if (cls === "LuaTransportLine") index("line contents", path + ".get_detailed_contents");
		else if (cls === "LuaItemStack") {
			if (value(path + ".is_deconstruction_item")) {
				for (const kind of ["entity", "tile"]) sequence(path, kind + "_filter_count", ["get_" + kind + "_filter"]);
			}
			if (value(path + ".is_blueprint")) {
				const layout = expect(path + ".get_blueprint_entities", "blueprint layout");
				if (layout?.[0] === "table" && layout[1] <= rows.size) {
					for (let i = 1; i <= layout[1]; i++) index("blueprint tags", path + ".get_blueprint_entity_tags[" + i + "]");
				}
				expect(path + ".get_blueprint_tiles", "blueprint tiles");
			}
			if (value(path + ".is_upgrade_item")) {
				const n = value(path + ".mapper_count");
				if (!Number.isSafeInteger(n) || n < 0 || n > rows.size) problem(path + ".mapper_count", "Unknown mapper count");
				else for (let i = 1; i <= n; i++) {
					for (const side of ["from", "to"]) index("mapper", path + ".get_mapper[" + i + "]." + side);
				}
			}
			if (value(path + ".is_item_with_inventory") || value(path + ".is_blueprint_book")) {
				index("item inventory", path + ".get_inventory[1]", "LuaInventory");
			}
		}
	}

	// Only count methods whose results have a path, including indexed results
	// and the reader's two explicitly named multiple-return tuples.
	for (const [path, [status]] of rows) {
		const dot = path.lastIndexOf(".");
		if (dot < 0) continue;
		const owner = path.slice(0, dot);
		const cls = objects.get(owner);
		if (!cls) continue;
		const [name, , nestedIndex] = path.slice(dot + 1).split("[");
		if (nestedIndex !== undefined) continue;
		if (path.endsWith("]") && rows.has(owner + "." + name)) continue;
		const method = classes.get(cls).methods.get(name);
		if (!method) continue;
		observedMethods.add(cls + "." + name);
		if (status === "table" && method.return_values.length === 1) {
			structure(path, method.return_values[0].type, name);
		}
	}
	const encountered = new Set(objects.values());
	const unexplored = [];
	for (const cls of encountered) {
		for (const m of candidates(classes.get(cls).methods)) {
			const name = cls + "." + m.name;
			if (!observedMethods.has(name)) unexplored.push({ name,
				arguments: m.parameters.filter(p => !p.optional).map(p => p.name) });
		}
	}
	return { objects: objects.size, classes: encountered.size, entities, attributes, indexed, items, requiredMembers,
		unknown, missing, nested, confirmedUnset, unresolved, unexplored };
}
