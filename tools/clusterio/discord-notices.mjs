#!/usr/bin/env node
// requires: Docker and the surface-export-controller container with Chat Relay installed on the controller
// produces: each server's Discord channels and where each Chat Relay notice goes there; exit 1 when a notice that is
//           switched on has no channel or the settings could not be read, 2 for usage
// does not: change a setting, contact Discord, check that the bot may write to a channel, or print the bot token
import { pathToFileURL } from "node:url";
import { parseCtlJson } from "../shared/cluster-instances.mjs";
import { developmentCluster, lastLine, report } from "../shared/cluster-transport.mjs";

const USAGE = `usage: npm run notices

Shows each server's Discord channels and where each Chat Relay notice goes.
Change a setting with: clusterioctl chat-relay set <field> <value> [--instance <name>]`;
const ARRIVAL = "surface_export.platform_transfer_complete";
const isId = value => /^\d{17,19}$/.test(value ?? "");

// The rules of Chat Relay (lib/channels.ts and lib/routes.ts). A value that is "off" or mistyped does not inherit.
function setting(config, name) {
	const raw = config[`chat_relay.${name}`];
	if (raw === null || raw === undefined || raw === "") return undefined;
	const text = String(raw).trim().toLowerCase();
	return typeof raw === "string" && (isId(text) || text === "off") ? text : "invalid";
}

export function channels(controller, server = {}) {
	const discord = isId(setting(controller, "default_server_id"));
	const shared = setting(controller, "default_channel_id");
	return {
		discord, separate: controller["chat_relay.separate_maintenance_channel"] === true,
		chat: setting(server, "channel_id") ?? (discord && shared === "off" ? undefined : shared),
		maintenance: setting(server, "maintenance_channel_id") ?? setting(controller, "default_maintenance_channel_id"),
	};
}

export function destination({ enabled, maintenance, both }, route) {
	if (!enabled) return "off";
	// Without a chat channel, Chat Relay uses a maintenance channel only after a Discord server was chosen.
	if (route.chat ? !isId(route.chat) : !route.discord) return "NOWHERE";
	const apart = route.separate && maintenance;
	return [(!apart || both) && route.chat && "chat",
		apart && isId(route.maintenance) && route.maintenance !== route.chat && "maintenance"].filter(Boolean).join(" + ") || "NOWHERE";
}

export function notices(controller) {
	const own = Object.keys(controller).map(key => /^chat_relay\.notify_(.+)$/.exec(key)?.[1]).filter(Boolean).map(name => ({ name,
		enabled: controller[`chat_relay.notify_${name}`], maintenance: controller[`chat_relay.maintenance_${name}`],
		both: controller[`chat_relay.both_${name}`] }));
	const saved = controller["chat_relay.plugin_notifications"] ?? {};
	return [{ name: "game chat", enabled: controller["chat_relay.factorio_to_discord"] }, ...own,
		...Object.entries({ [ARRIVAL]: { enabled: true, unsaved: true }, ...saved }).map(([name, choice]) => ({ name, ...choice }))];
}

export async function main(argv, { out = process.stdout, err = process.stderr, cluster = developmentCluster } = {}) {
	if (argv.length) {
		const help = argv.length === 1 && ["--help", "-h"].includes(argv[0]);
		(help ? out : err).write(`${USAGE}\n`);
		return help ? 0 : 2;
	}
	const print = line => out.write(`${line}\n`);
	const config = async (...args) => JSON.parse(lastLine(await cluster.ctlAsync(...args, "--output", "json")));
	let controller, servers;
	try {
		const [settings, list] = await Promise.all([config("controller", "config", "list"), cluster.ctlAsync("instance", "list", "--output", "json")]);
		controller = settings;
		if (controller["chat_relay.load_plugin"] !== true) throw new Error("Chat Relay is not loaded on the controller");
		servers = await Promise.all(parseCtlJson(list, "instance list").filter(row => !row.isDeleted && !row.isTemplate)
			.map(async ({ id, name }) => ({ name, route: channels(controller, await config("instance", "config", "list", String(id))) })));
	} catch (error) { return report(err, "Could not read the notice settings: ", error, 1); }
	for (const { name, route } of servers) {
		print(`${name}: chat ${route.chat ?? "none"}, maintenance ${route.separate ? route.maintenance ?? "none" : "not separate"}`);
	}
	// A host belongs to no server, so its notice uses only the shared channels.
	const everywhere = [{ name: "all hosts", route: channels(controller) }];
	const lost = [];
	print("");
	for (const notice of notices(controller)) {
		const goes = (notice.name === "host_connections" ? everywhere : servers).map(({ name, route }) => ({ name, to: destination(notice, route) }));
		const same = new Set(goes.map(({ to }) => to)).size === 1;
		print(`${notice.name}: ${same ? goes[0].to : goes.map(({ name, to }) => `${name} ${to}`).join(", ")}${notice.unsaved ? " (its default, but off in Chat Relay 2.2.x)" : ""}`);
		if (goes.some(({ to }) => to === "NOWHERE")) lost.push(notice.name);
	}
	if (!lost.length) return 0;
	print(`\nSwitched on, but without a channel: ${lost.join(", ")}`);
	print("Set the shared chat channel: clusterioctl chat-relay set default_channel_id <channel ID>");
	return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
