import type { Controller, InstanceRecord } from "@clusterio/controller";
import type { PendingTransferIntent } from "./controller-types.js";

type Arrival = { ship_name: string; destination_instance: string; source_instance: string };
type Send = (instance: InstanceRecord, data: Arrival) => void;

// Chat Relay blanks links and paths. Never send a sentence with a missing ship or destination.
function displayName(value: unknown): string {
	if (typeof value !== "string") return "";
	const name = value.replace(/\s+/g, " ").replace(/(?!\u200d)[\p{Cc}\p{Cf}]/gu, "")
		.replace(/\[\/?(?:color|font)(?:=[^\]]*)?\]/gi, "").trim();
	if (!/[^\s\u200d]/u.test(name) || /\w:\/|www\.|discord\.gg|discord(?:app)?\.com\/invite|\\|(?:^|[^\p{L}\p{M}\p{N}%+])\/[^\s\d]/iu.test(name)) return "";
	// Keep the collision suffix visible within Chat Relay's display limit.
	if (name.length <= 100) return name;
	const suffix = / #\d{1,10}$/.exec(name)?.[0] ?? "";
	return name.slice(0, 99 - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + "…" + suffix;
}

export class PlatformArrivals {
	private send?: Send;

	readonly events = {
		platform_transfer_complete: {
			label: "Platform Transfer Complete",
			description: "Announce the ship’s final name on the destination after a successful transfer.",
			template: "{ship_name} arrived at {destination_instance}",
			defaults: { enabled: true },
			example: { ship_name: "Odyssey", destination_instance: "Gleba", source_instance: "Nauvis" },
			variables: { source_instance: (data: Arrival) => data.source_instance },
			subscribe: (send: Send) => {
				this.send = send;
				return () => { if (this.send === send) this.stop(); };
			},
		},
	};

	stop() { this.send = undefined; }

	async announce(controller: Controller, intent: PendingTransferIntent, arrivalName: string, retired: Promise<boolean>) {
		const send = this.send;
		if (!send || intent.rollbackPending) return;
		const destination = controller.instances.get(intent.targetInstanceId);
		const host = destination?.config.get("instance.assigned_host");
		if (!destination || host == null || !(await retired)) return;
		if (this.send !== send || controller.instances.get(intent.targetInstanceId) !== destination
			|| destination.config.get("instance.assigned_host") !== host || !controller.hosts.get(host)?.connected
			|| destination.status !== "running" || destination.config.get("instance.is_template")
			|| !destination.config.get("surface_export.load_plugin")) return;
		const ship = displayName(arrivalName);
		const name = displayName(destination.config.get("instance.name"));
		if (!ship || !name) return;
		const source = controller.instances.get(intent.sourceInstanceId);
		return send(destination, {
			ship_name: ship, destination_instance: name,
			source_instance: displayName(source?.config.get("instance.name")),
		});
	}
}
