local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local stub = setmetatable({}, {__index = function() return noop end})
local commands, console, player_messages, opened = {}, {}, {}, {}
local force = {name = "player", platforms = {}}
local player = {index = 1, name = "admin-one", admin = true, valid = true, force = force,
    print = function(message) player_messages[#player_messages+1] = message end}
local modules = {['interfaces/gui/transaction-dashboard'] = {
    open = function(target, limit) opened[#opened+1] = {player = target, limit = limit} end}}
local env = setmetatable({log = noop,
    rcon = {print = function(message) console[#console+1] = message end},
    commands = {add_command = function(name, _, fn) commands[name] = fn end}}, {__index = _G})
env.game = {players = {player}, forces = {player = force},
    get_player = function(index) return env.game.players[index] end}
env.require = function(path) return modules[path:match('^modules/surface_export/(.*)$')] or stub end
modules['interfaces/commands/base'] = assert(loadfile(root .. 'interfaces/commands/base.lua', 't', env))()
assert(loadfile(root .. 'interfaces/commands/transaction-dashboard.lua', 't', env))()

local function reset() console, player_messages, opened = {}, {}, {} end
local function joined(list) return table.concat(list, ' | ') end

reset()
commands['transaction-dashboard']({player_index = 1, parameter = '10'})
assert(#opened == 1, "player-run /transaction-dashboard did not open the dashboard; player saw: " .. joined(player_messages))
assert(opened[1].player == player and opened[1].limit == 10, "dashboard opened for the wrong player or without its limit")

reset()
commands['transaction-dashboard']({player_index = 1, parameter = '0'})
assert(#opened == 0, "invalid limit 0 opened the dashboard")
assert(joined(player_messages):find('Invalid limit', 1, true), "invalid limit 0 was not reported to the player")

reset()
commands['transaction-dashboard']({})
assert(#opened == 0, "console-run /transaction-dashboard opened a dashboard")
assert(#console == 1 and console[1]:find('must be run by a player', 1, true), "console caller got: " .. joined(console))
assert(not console[1]:find('Command error', 1, true), "console caller hit a handler error: " .. console[1])

print("PASS player-run commands resolve ctx.player: dashboard opens with its limit, an invalid limit and console callers are told why")
