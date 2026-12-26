import test from "node:test";
import assert from "node:assert/strict";
import { main } from "../../tools/clusterio/discord-notices.mjs";

const CHAT = "100000000000000001", STAFF = "100000000000000002", DISCORD = "100000000000000003";
const relay = settings => Object.fromEntries(Object.entries({ load_plugin: true, factorio_to_discord: false, ...settings })
	.map(([name, value]) => [`chat_relay.${name}`, value]));

async function run(controller, servers, argv = []) {
	const text = { out: "", err: "" };
	const names = Object.keys(servers);
	const cluster = { async ctlAsync(...args) {
		if (args[0] === "controller") return JSON.stringify(controller);
		if (args[1] === "list") return JSON.stringify(names.map((name, id) => ({ name, id })));
		if (servers[names[args[3]]] instanceof Error) throw servers[names[args[3]]];
		return JSON.stringify(relay(servers[names[args[3]]]));
	} };
	const code = await main(argv, { cluster, out: { write: part => { text.out += part; } }, err: { write: part => { text.err += part; } } });
	return { code, ...text };
}

// The development cluster on 2026-12-26: a ship arrived, nothing was posted and no log said so.
const silent = { default_server_id: DISCORD, separate_maintenance_channel: true };
const staff = { maintenance_channel_id: STAFF };

test("an arrival notice that no channel would show is named, and the command fails", async () => {
	const { code, out } = await run(relay(silent), { West: staff, East: staff });
	assert.equal(code, 1);
	assert.match(out, new RegExp(`West: chat none, maintenance ${STAFF}`));
	assert.match(out, /platform_transfer_complete: NOWHERE/);
	assert.match(out, /without a channel: surface_export\.platform_transfer_complete\n.*set default_channel_id/);
});

test("a chat channel or a notice sent to the maintenance channel is enough, and one server without either is named", async () => {
	const arrival = choice => ({ ...silent, plugin_notifications: { "surface_export.platform_transfer_complete": choice } });
	assert.equal((await run(relay({ default_channel_id: CHAT }), { West: {}, East: {} })).code, 0);
	assert.match((await run(relay(arrival({ enabled: true, maintenance: true })), { West: staff })).out, /complete: maintenance\n/);
	assert.match((await run(relay(arrival({ enabled: false, maintenance: false })), { West: {} })).out, /complete: off\n/);
	const { code, out } = await run(relay({ default_channel_id: CHAT }), { West: {}, East: { channel_id: "off" } });
	assert.equal(code, 1);
	assert.match(out, /complete: West chat, East NOWHERE/);
});

test("a notice about a host uses only the shared channels", async () => {
	const { code, out } = await run(relay({ notify_host_connections: true, notify_autosaves: true }), { West: { channel_id: CHAT } });
	assert.equal(code, 1);
	assert.match(out, /host_connections: NOWHERE\nautosaves: chat/);
});

test("settings that cannot be read are never shown as a working notice", async () => {
	for (const [controller, server] of [[relay({ load_plugin: false }), {}], [{}, {}], [relay({ default_channel_id: CHAT }), new Error("no answer within 60 s")]]) {
		const { code, out, err } = await run(controller, { West: server });
		assert.deepEqual([code, out], [1, ""]);
		assert.match(err, /Could not read the notice settings: (Chat Relay is not loaded|no answer)/);
	}
	assert.equal((await run(relay({}), {}, ["--all"])).code, 2);
});
