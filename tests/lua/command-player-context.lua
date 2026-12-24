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

local requests = {}
modules['interfaces/commands/base'] = env.require('modules/surface_export/interfaces/commands/base')
local plain = env.require
env.require = function(path)
    if path == 'modules/clusterio/api' then return {send_json = function(channel, data) requests[#requests+1] = {channel = channel, data = data} end} end
    return plain(path)
end
assert(loadfile(root .. 'interfaces/commands/plugin-import-file.lua', 't', env))()
reset()
commands['plugin-import-file']({player_index = 1, parameter = 'ship.json Beta'})
local request = requests[1]
assert(request.channel == 'surface_import_file_request' and request.data.filename == 'ship.json' and request.data.platform_name == 'Beta'
    and request.data.requested_by == 1, 'the server does not learn which player asked')
assert(joined(player_messages):find('You will be told here how it ended.', 1, true), joined(player_messages))
reset()
commands['plugin-import-file']({parameter = 'ship.json'})
assert(requests[2].data.requested_by == nil and joined(console):find('The server log says how it ended.', 1, true), joined(console))
print("PASS an import from a file names the player who asked and says where its result appears")

print("PASS player-run commands resolve ctx.player: dashboard opens with its limit, an invalid limit and console callers are told why")
