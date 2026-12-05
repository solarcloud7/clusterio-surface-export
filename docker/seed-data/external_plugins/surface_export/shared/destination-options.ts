import type { HostNodeModel, InstanceNodeModel } from "./dto.js";
import { mayReach, type GatewayLinkPair } from "./gateway-links.js";

type InstanceTree = { hosts: HostNodeModel[]; unassignedInstances: InstanceNodeModel[] };
export type DestinationOption = { value: number; label: string; disabled: boolean };

export function destinationOptions(tree: InstanceTree | null, sourceInstanceId?: number, links?: readonly GatewayLinkPair[]): DestinationOption[] {
	if (!tree) return [];
	return [...tree.hosts.flatMap(host => host.instances), ...tree.unassignedInstances]
		.filter(instance => instance.instanceId !== sourceInstanceId)
		.map(instance => {
			const label = instance.gamePort ? `${instance.instanceName} :${instance.gamePort}` : instance.instanceName;
			const unlinked = links !== undefined && sourceInstanceId !== undefined && !mayReach(links, sourceInstanceId, instance.instanceId);
			return {
				value: instance.instanceId,
				label: unlinked ? `${label} (not linked)` : label,
				disabled: unlinked || !instance.connected || instance.status !== "running",
			};
		})
		.sort((a, b) => a.label.localeCompare(b.label));
}

export function canSelectDestination(options: DestinationOption[], instanceId: number | null): boolean {
	return options.some(option => option.value === instanceId && !option.disabled);
}
