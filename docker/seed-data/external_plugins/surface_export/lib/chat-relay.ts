import type { Controller, InstanceRecord } from "@clusterio/controller";
import type { PendingTransferIntent } from "./controller-types.js";

type Arrival = { ship_name: string; destination_instance: string; source_instance: string };
type Send = (instance: InstanceRecord, data: Arrival) => void;

// Chat Relay blanks links and paths. Never send a sentence with a missing ship or destination.
function displayName(value: unknown): string {
	if (typeof value !== "string") return "";
	const name = value.replace(/\[\/?(?:color|font)(?:=[^\]]*)?\]/gi, "")
		.replace(/\s+/g, " ").replace(/(?!\u200d)[\p{Cc}\p{Cf}]/gu, "").trim();
	return /\w:\/|www\.|discord\.gg|discord(?:app)?\.com\/invite|\\|(?:^|[^\p{L}\p{M}\p{N}%+])\/[^\s\d]/iu.test(name)
		? "" : name;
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

	announce(controller: Controller, intent: PendingTransferIntent, arrivalName: string, warn: () => void) {
		if (!this.send || intent.rollbackPending) return;
		try {
			const destination = controller.instances.get(intent.targetInstanceId);
			if (!destination || destination.status !== "running" || destination.config.get("instance.is_template")
				|| !destination.config.get("surface_export.load_plugin")) return;
			const host = destination.config.get("instance.assigned_host");
			if (host == null || !controller.hosts.get(host)?.connected) return;
			const ship = displayName(arrivalName);
			const name = displayName(destination.config.get("instance.name"));
			if (!ship || !name) { warn(); return; }
			const source = controller.instances.get(intent.sourceInstanceId);
			void Promise.resolve(this.send(destination, {
				ship_name: ship, destination_instance: name,
				source_instance: displayName(source?.config.get("instance.name")),
			})).catch(warn);
		} catch { warn(); }
	}
}
