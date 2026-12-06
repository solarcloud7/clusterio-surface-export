local HUB_NAME = "surfexp_gateway_hub"

local locations = {}
local connections = {}

local hub = {
	type = "space-location",
	name = HUB_NAME,
	hidden = false,
	draw_orbit = true,
	icon = "__surfexp_gateways__/graphics/icons/gateway-hub.png",
	starmap_icon = "__surfexp_gateways__/graphics/icons/starmap-gateway-hub-padded.png",
	starmap_icon_size = 640,
	starmap_icon_orientation = 0,
	subgroup = "planets",
	order = "z[surfexp-gateway]-0",
	gravity_pull = -10,
	distance = 0,
	orientation = 0.245,
	magnitude = 5,
	label_orientation = 0,
}
locations[#locations + 1] = hub

connections[#connections + 1] = {
	type = "space-connection",
	name = "surfexp_gateway_link_hub",
	subgroup = "planet-connections",
	from = "nauvis",
	to = HUB_NAME,
	order = "z[surfexp-gateway]-0-nauvis",
	length = 15001,
}

data:extend(locations)
data:extend(connections)

data:extend({
	{
		type = "sprite",
		name = "surfexp-teleport",
		filename = "__surfexp_gateways__/graphics/icons/teleport.png",
		size = 64,
		flags = {"gui-icon"},
	},
})

local lab_select = function(color)
	return {
		border_color = color,
		cursor_box_type = "entity",
		mode = { "any-entity" },
	}
end

data:extend({
	{
		type = "selection-tool",
		name = "selection-lab-tool",
		icons = {
			{ icon = "__base__/graphics/icons/blueprint.png", icon_size = 64, tint = { r = 0.6, g = 1, b = 0.8 } },
		},
		subgroup = "tool",
		order = "z[selection-lab-tool]",
		stack_size = 1,
		flags = { "only-in-cursor", "spawnable", "not-stackable" },
		select = lab_select({ r = 0.25, g = 0.75, b = 1 }),
		alt_select = lab_select({ r = 0.35, g = 1, b = 0.35 }),
		reverse_select = lab_select({ r = 1, g = 0.75, b = 0.25 }),
		alt_reverse_select = lab_select({ r = 1, g = 0.3, b = 0.3 }),
	},
	{
		type = "custom-input",
		name = "selection-lab-undo",
		key_sequence = "CONTROL + ALT + Z",
	},
	{
		type = "custom-input",
		name = "selection-lab-redo",
		key_sequence = "CONTROL + ALT + Y",
	},
})
