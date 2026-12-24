-- Every command goes through the real check in commands/base.lua. Only the work behind it is replaced.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local REFUSAL = "Error: Only admins can use this command"
local function noop() end

local function source(path)
    local file = assert(io.open(root .. path, "r"))
    local text = file:read("*a")
    file:close()
    return text
end

local function person(admin)
    local said = {}
    return {index = 1, name = "someone", admin = admin, valid = true, print = function(message) said[#said + 1] = message end}, said
end

-- edits: a file in the module, and what to replace in it. Used to see the check fail.
local function load_module(path, env, edits)
    local text = source(path)
    if edits and edits[path] then
        local count
        text, count = text:gsub(edits[path][1], edits[path][2])
        assert(count == 1, "the text to change is not in " .. path)
    end
    return assert(load(text, "@" .. path, "t", env))()
end

local function commands_of(edits)
    local registered, reached = {}, {}
    local stub = setmetatable({}, {__index = function() return noop end})
    local env = setmetatable({log = noop, commands = {add_command = function(name, _, run) registered[name] = run end}}, {__index = _G})
    local base
    local function marking(kind)
        return function(name, help) return base[kind](name, help, function() reached[name] = true end) end
    end
    local watched = setmetatable({admin_command = marking("admin_command"), command = marking("command")}, {__index = function(_, key) return base[key] end})
    env.require = function(path)
        local file = path:match("^modules/surface_export/(interfaces/commands/.*)$")
        if not file then return stub end
        if file == "interfaces/commands/base" then return watched end
        return load_module(file .. ".lua", env, edits) or true
    end
    base = load_module("interfaces/commands/base.lua", env, edits)
    load_module("interfaces/commands.lua", env, edits)
    return registered, function(name, admin)
        local player, said = person(admin)
        env.game = {players = {player}, forces = {}, get_player = function() return player end}
        reached[name] = nil
        registered[name]({name = name, player_index = 1})
        return reached[name] == true, table.concat(said, "\n")
    end
end

-- The commands that a player who is not an administrator gets past the check.
local function open_to_all(edits)
    local registered, run = commands_of(edits)
    assert(registered["plugin-import-file"] and registered["transfer-platform"] and registered["transaction-dashboard"], "commands are missing")
    local open = {}
    for name in pairs(registered) do
        assert(run(name, true), "an administrator does not reach /" .. name)
        local reached, said = run(name, false)
        if reached or said ~= REFUSAL then open[#open + 1] = name end
    end
    table.sort(open)
    return table.concat(open, " ")
end

assert(open_to_all() == "teleport", "open to every player: " .. open_to_all())
print("PASS a player who is not an administrator is refused by every command except /teleport")

local without_check = open_to_all({["interfaces/commands/base.lua"] = {"if not ctx%.is_admin then", "if false then"}})
assert(select(2, without_check:gsub("%S+", "")) > 10, "a missing check in base.lua was not noticed: " .. without_check)
local import_open = open_to_all({["interfaces/commands/plugin-import-file.lua"] = {"Base%.admin_command", "Base.command"}})
assert(import_open == "plugin-import-file teleport", "an unchecked import was not noticed: " .. import_open)
print("PASS the test notices a missing check, for all commands or for one")

-- Prints what a command says to an administrator, with one stored export and one surface.
local function hints(name)
    local helps, lines = {}, {}
    local env = setmetatable({log = noop, rcon = {print = function(text) lines[#lines + 1] = text end},
        storage = {platform_exports = {["1_ship"] = {platform_name = "ship", timestamp = "now"}}},
        game = {forces = {}, players = {}, surfaces = {{index = 1, name = "nauvis"}}}}, {__index = _G})
    local run
    env.commands = {add_command = function(_, help, fn) helps[1], run = help, fn end}
    env.require = function(path)
        if path == "modules/surface_export/interfaces/commands/base" then return load_module("interfaces/commands/base.lua", env) end
        return setmetatable({}, {__index = function() return noop end})
    end
    load_module("interfaces/commands/" .. name .. ".lua", env)
    run({name = name})
    env.storage.platform_exports = nil
    run({name = name})
    assert(#lines > 1, name .. " printed nothing")
    return helps[1] .. " " .. table.concat(lines, " ")
end
local registered = commands_of()
for _, name in ipairs({"list-exports", "list-surfaces"}) do
    local text = hints(name)
    assert(not text:find("Command error", 1, true), text)
    for word in text:gmatch("%f[%w]%l+%-%l[%l%-]*") do assert(registered[word], "/" .. name .. " names the command " .. word .. ", which does not exist") end
end
print("PASS the hints of the two lists name only commands that exist")

local function clears_history(admin, edits)
    local cleared = 0
    local history = {clear = function() cleared = cleared + 1 end}
    local env = setmetatable({game = {players = {(person(admin))}}, require = function() return history end}, {__index = _G})
    local dashboard = load_module("interfaces/gui/transaction-dashboard.lua", env, edits)
    -- Drawing the emptied window needs the game. The history is cleared before that.
    pcall(dashboard.on_gui_click, {player_index = 1, element = {valid = true, name = "transaction_dashboard_clear"}})
    return cleared == 1
end

assert(clears_history(true), "an administrator cannot clear the history")
assert(not clears_history(false), "a player who is not an administrator cleared the history")
assert(clears_history(false, {["interfaces/gui/transaction-dashboard.lua"] = {"if player%.admin then", "if true then"}}),
    "a missing check in the dashboard was not noticed")
print("PASS only an administrator clears the transfer history in the game")
