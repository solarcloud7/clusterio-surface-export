local root = "docker/seed-data/external_plugins/surface_export/module/"

local function element(spec, parent)
	local node = {valid = true, children = {}, name = spec and spec.name, type = spec and spec.type}
	node.add = function(child_spec)
		local child = element(child_spec, node)
		node.children[#node.children + 1] = child
		if child.name then node[child.name] = child end
		return child
	end
	node.destroy = function()
		node.valid = false
		if parent and node.name then parent[node.name] = nil end
	end
	return node
end

local player = {valid = true, index = 1, gui = {top = element(), screen = element()}}
local env = setmetatable({storage = {}}, {__index = _G})
local Links = assert(loadfile(root .. "interfaces/gui/community-links.lua", "t", env))()

local button = player.gui.top.add{type = "sprite-button", name = "surfexp_discord_button"}
local frame = player.gui.screen.add{type = "frame", name = "surfexp_discord_frame"}
local other = player.gui.top.add{type = "button", name = "surfexp_other_button"}
Links.refresh(player)
assert(not button.valid and not frame.valid and other.valid, "a Discord button and window left in an existing save are removed, and other GUI is left alone")
print("PASS retired Discord GUI is removed and other GUI is left alone")
