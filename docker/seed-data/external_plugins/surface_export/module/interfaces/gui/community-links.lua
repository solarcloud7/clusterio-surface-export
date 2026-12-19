local CommunityLinks = {}

local RETIRED = {top = "surfexp_discord_button", screen = "surfexp_discord_frame"}

function CommunityLinks.refresh(player)
	storage.surface_export_community = nil
	if not (player and player.valid) then return end
	for root, name in pairs(RETIRED) do
		local element = player.gui[root][name]
		if element then element.destroy() end
	end
end

return CommunityLinks
