import type { Controller, InstanceRecord } from "@clusterio/controller";
import type { PendingTransferIntent } from "../common/controller-types.js";

type Arrival = { ship_name: string; destination_instance: string; source_instance: string };
type Send = (instance: InstanceRecord, data: Arrival) => void | Promise<void>;
type ReleasedSend = (instance: InstanceRecord, event: string, data: Pick<Arrival, "ship_name" | "source_instance">) => Promise<void>;

const LABEL = "Platform Transfer Complete";
const DESCRIPTION = "Announce the ship’s final name on the destination after a successful transfer.";

// Chat Relay refuses a name with a slash that looks like a path, and 2.2.x refuses every slash. Similar characters keep
// the name readable. Never send a sentence with a missing ship or destination.
function displayName(value: unknown): string {
	if (typeof value !== "string") return "";
	const name = value.replace(/\s+/g, " ").replace(/(?!\u200d)[\p{Cc}\p{Cf}]/gu, "")
		.replace(/\[\/?(?:color|font)(?:=[^\]]*)?\]/gi, "").trim().replaceAll("/", "\u2215").replaceAll("\\", "\u2216");
	if (/\[(?:color|font)(?:=[^\]]*)?\]/i.test(name) || !/[^\s\u200d]/u.test(name) || /www\.|discord\.gg/i.test(name)) return "";
	// Keep the collision suffix visible within Chat Relay's display limit.
	if (name.length <= 100) return name;
	const suffix = / #\d{1,10}$/.exec(name)?.[0] ?? "";
	return name.slice(0, 99 - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + "…" + suffix;
}

// Snapshot before go_live. The record or its host can change while activation and cleanup are in flight.
export function watchDestination(controller: Pick<Controller, "instances">, id: number) {
	try {
		const record = controller.instances?.get(id);
		const host = record?.config?.get("instance.assigned_host");
		return () => Boolean(record && !record.isDeleted && controller.instances.get(id) === record
			&& host != null && record.config.get("instance.assigned_host") === host);
	} catch (error) {
		// Only surface lookup failures inside the optional notice's guarded async delivery.
		return () => { throw error; };
	}
}

export class PlatformArrivals {
	private emit?: Send;

	readonly events = {
		platform_transfer_complete: {
			label: LABEL,
			description: DESCRIPTION,
			// Chat Relay puts the name of the destination in front of every message.
			template: "`{ship_name}` arrived from {source_instance}",
			defaults: { enabled: true },
			example: { ship_name: "Odyssey", destination_instance: "Gleba", source_instance: "Nauvis" },
			variables: { destination_instance: (data: Arrival) => data.destination_instance },
			subscribe: (send: Send) => {
				this.emit = send;
				return () => { if (this.emit === send) this.stop(); };
			},
		},
	};

	/** The same event for Chat Relay 2.2.x, which knows only this form. Later versions use `events` and then ignore this one. */
	readonly released = {
		events: [{
			name: "platform_transfer_complete", label: LABEL, description: DESCRIPTION,
			message: "{ship_name} arrived from {source_instance}",
			sample: { ship_name: "Odyssey", source_instance: "Nauvis" },
		}],
		subscribe: (send: ReleasedSend) => this.events.platform_transfer_complete.subscribe((instance, data) =>
			// 2.2.x also refuses the character that joins two emoji into one.
			send(instance, "platform_transfer_complete", {
				ship_name: data.ship_name.replaceAll("\u200d", ""), source_instance: data.source_instance.replaceAll("\u200d", ""),
			})),
	};

	stop() { this.emit = undefined; }

	async announce(controller: Controller, intent: PendingTransferIntent, arrivalName: string, retired: Promise<boolean>, current: () => boolean) {
		const send = this.emit;
		if (!send || intent.rollbackPending) return;
		const destination = controller.instances.get(intent.targetInstanceId);
		const host = destination?.config.get("instance.assigned_host");
		if (!destination || host == null || !(await retired)) return;
		if (!current() || this.emit !== send || controller.instances.get(intent.targetInstanceId) !== destination
			|| destination.config.get("instance.assigned_host") !== host || !controller.hosts.get(host)?.connected
			|| destination.status !== "running" || destination.config.get("instance.is_template")
			|| !destination.config.get("surface_export.load_plugin")) return;
		const ship = displayName(arrivalName);
		const name = displayName(destination.config.get("instance.name"));
		if (!ship || !name) throw new Error(`Chat Relay does not accept the name of the ${ship ? "server" : "ship"}`);
		const source = controller.instances.get(intent.sourceInstanceId);
		return send(destination, {
			ship_name: ship, destination_instance: name,
			source_instance: displayName(source?.config.get("instance.name")) || "another server",
		});
	}
}
