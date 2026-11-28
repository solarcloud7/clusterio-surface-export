// requires: the config-attrs fixture context (a clone of lab-transfer-fixture-v1 on the source host)
// produces: on the clone, a pump with a fluid filter holding 100 of that fluid, the hub with "read empty slots" and a
//           quality item signal, and a steel chest with "read empty slots" and its signal cleared; a verdict per
//           setting from plain Lua reads on the source before the export and on the destination after the transfer
// does not: use the plugin's export or validation as its oracle, or touch entities the fixture already had
export function createSettingsCase(context) {
	const { lua, say, fail, pass, platformLua, SOURCE_HOST, DEST_HOST } = context;
	const asArray = value => (Array.isArray(value) ? value : Object.values(value || {}));

	const EMPTY_SLOTS = "local cb = e.get_control_behavior()\nif cb == nil then return 'no-control-behavior' end\n";
	const SIGNAL = "local sig = cb.empty_slots_signal\nif sig == nil then return 'none' end\n"
		+ "local quality = sig.quality == nil and 'normal' or (type(sig.quality) == 'string' and sig.quality or sig.quality.name)\n"
		+ "return tostring(sig.type or 'item') .. ':' .. tostring(type(sig.name) == 'string' and sig.name or sig.name.name) .. ':' .. quality";
	const emptySlots = (prefix, on, signal, expect) => [
		{ key: `${prefix}_read_empty_slots`, on,
			write: "e.get_or_create_control_behavior().read_empty_slots = true",
			read: `${EMPTY_SLOTS}return tostring(cb.read_empty_slots)`, expect: "true" },
		{ key: `${prefix}_empty_slots_signal`, on,
			write: `e.get_or_create_control_behavior().empty_slots_signal = ${signal}`,
			read: EMPTY_SLOTS + SIGNAL, expect },
	];
	const SETTINGS = [
		{ key: "pump_fluid_filter", on: "pump",
			write: "assert(e.set_fluid_filter(1, 'water') == true, 'the pump refused the filter')",
			read: "local f = e.get_fluid_filter(1)\nreturn f and f.name or 'nil'", expect: "water" },
		{ key: "pump_filtered_fluid", on: "pump",
			write: "assert(e.insert_fluid{ name = 'water', amount = 100 } == 100, 'the filtered pump refused its own fluid')",
			read: "return string.format('%.0f', e.get_fluid_count('water'))", expect: "100" },
		...emptySlots("hub", "hub", "{ type = 'item', name = 'iron-plate', quality = 'uncommon' }", "item:iron-plate:uncommon"),
		...emptySlots("chest", "chest", "nil", "none"),
	];
	const NAMES = { pump: "pump", chest: "steel-chest" };

	const functions = field => SETTINGS.map(row => `${field}['${row.key}'] = function(e)\n${row[field === "writers" ? "write" : "read"]}\nend`).join("\n");
	const FIND = `local function find(on, x, y)
  if on == 'hub' then return p.hub end
  local found = s.find_entities_filtered{ name = on == 'pump' and '${NAMES.pump}' or '${NAMES.chest}', position = { x, y }, radius = 0.3 }
  return found[1]
end`;

	function arm() {
		const specs = SETTINGS.map(row => `  { key = '${row.key}', on = '${row.on}' },`).join("\n");
		return asArray(lua(SOURCE_HOST, `${platformLua()}
local maxx = -math.huge
for _, e in pairs(s.find_entities_filtered{}) do if e.position.x > maxx then maxx = e.position.x end end
local bx = math.floor(maxx) + 6
local tiles = {}
for x = bx, bx + 6 do for y = 0, 4 do tiles[#tiles + 1] = { name = 'space-platform-foundation', position = { x, y } } end end
s.set_tiles(tiles)
local ents = { hub = p.hub }
ents.pump = s.create_entity{ name = '${NAMES.pump}', position = { bx + 1.5, 2 }, force = 'player', raise_built = false }
ents.chest = s.create_entity{ name = '${NAMES.chest}', position = { bx + 4.5, 1.5 }, force = 'player', raise_built = false }
local writers, readers = {}, {}
${functions("writers")}
${functions("readers")}
local rows = {}
for _, spec in ipairs({
${specs}
}) do
  local e = ents[spec.on]
  local row = { key = spec.key, on = spec.on, placed = e ~= nil and e.valid }
  if row.placed then
    row.x = e.position.x row.y = e.position.y
    local d_ok, d = pcall(function() return readers[spec.key](e) end)
    row.default = d_ok and d or ('THREW: ' .. tostring(d))
    local w_ok, w_err = pcall(function() writers[spec.key](e) end)
    if not w_ok then row.error = tostring(w_err) end
    local r_ok, r = pcall(function() return readers[spec.key](e) end)
    row.value = r_ok and r or ('THREW: ' .. tostring(r))
  end
  rows[#rows + 1] = row
end
return { success = true, rows = rows }`).rows);
	}

	function read(host, rows) {
		const targets = rows.map(row => `  { key = '${row.key}', on = '${row.on}', x = ${row.x}, y = ${row.y} },`).join("\n");
		return new Map(asArray(lua(host, `${platformLua()}
${FIND}
local readers = {}
${functions("readers")}
local rows = {}
for _, t in ipairs({
${targets}
}) do
  local e = find(t.on, t.x, t.y)
  local row = { key = t.key, found = e ~= nil and e.valid }
  if row.found then
    local ok, v = pcall(function() return readers[t.key](e) end)
    row.value = ok and v or ('THREW: ' .. tostring(v))
  end
  rows[#rows + 1] = row
end
return { success = true, rows = rows }`).rows).map(row => [row.key, row]));
	}

	let armed = [];
	let surviving = [];
	return {
		async prepare() {
			say("\n=== SETTINGS SOURCE: pump fluid filter and read-empty-slots, written and read back ===");
			const byKey = new Map(arm().map(row => [row.key, row]));
			armed = [];
			for (const spec of SETTINGS) {
				const row = byKey.get(spec.key);
				if (!row || !row.placed) fail(`${spec.key}: the ${spec.on} was not placed on the source`);
				else if (row.error) fail(`${spec.key}: the source write threw: ${row.error}`);
				else if (row.value !== spec.expect) fail(`${spec.key}: the source reads ${JSON.stringify(row.value)} after the write, expected ${JSON.stringify(spec.expect)}`);
				else if (row.default === spec.expect) fail(`${spec.key}: the armed value equals the default ${JSON.stringify(row.default)}, so a destination read would prove nothing`);
				else {
					say(`  armed ${spec.key} on the ${spec.on}@${row.x},${row.y} = ${JSON.stringify(row.value)} (default ${JSON.stringify(row.default)})`);
					armed.push({ ...spec, x: row.x, y: row.y });
				}
			}
		},
		async source() {
			const rows = armed.length ? read(SOURCE_HOST, armed) : new Map();
			surviving = [];
			for (const spec of armed) {
				const row = rows.get(spec.key);
				if (!row || !row.found) fail(`${spec.key}: the ${spec.on} vanished from the source before the export`);
				else if (row.value !== spec.expect) fail(`${spec.key}: the source reads ${JSON.stringify(row.value)} before the export, not the armed ${JSON.stringify(spec.expect)}`);
				else surviving.push(spec);
			}
		},
		async verify() {
			say("\n=== SETTINGS DESTINATION: plain Lua reads on the arrived entities ===");
			const rows = surviving.length ? read(DEST_HOST, surviving) : new Map();
			for (const spec of surviving) {
				const row = rows.get(spec.key);
				if (!row || !row.found) fail(`${spec.key}: the ${spec.on} was not found on the destination at ${spec.x},${spec.y}`);
				else if (row.value !== spec.expect) fail(`${spec.key}: destination reads ${JSON.stringify(row.value)}, expected ${JSON.stringify(spec.expect)}: the setting did NOT survive the transfer`);
				else pass(`${spec.key} survived: the ${spec.on}@${spec.x},${spec.y} reads ${JSON.stringify(row.value)}`);
			}
		},
	};
}
