import { CAPTION_WIDTH } from "../../shared/edge-geometry.js";
import type { PlatformStatusFields } from "../shared/platform-actions.js";

export type PlatformLike = PlatformStatusFields & {
	platformUid?: string | null;
	platformIndex: number;
	platformName: string;
	forceName?: string;
	hasSpaceHub?: boolean;
};

export type InstanceLike = {
	instanceId: number;
	instanceName: string;
	gamePort?: number | null;
	address?: string;
	status?: string;
	connected?: boolean;
	autoPause?: boolean;
	planets?: string[] | null;
	modPackId?: number | null;
	platforms?: PlatformLike[];
	platformError?: string | null;
};

export type HostLike = {
	hostId: number;
	hostName: string;
	connected?: boolean;
	instances?: InstanceLike[];
};

export type TreeLike = {
	forceName?: string;
	hosts?: HostLike[];
	unassignedInstances?: InstanceLike[];
};

export function instanceNodeId(instanceId: number): string {
	return `instance:${instanceId}`;
}

export function instanceIdFromNodeId(nodeId: string | null | undefined): number | null {
	if (!nodeId || !nodeId.startsWith("instance:")) {
		return null;
	}
	const id = Number(nodeId.slice("instance:".length));
	return Number.isFinite(id) ? id : null;
}

export const UNASSIGNED_HOST_KEY = "unassigned";

export const ALL_HOSTS = "all";

export type HandleSide = "top" | "right" | "bottom" | "left";

export function sourceHandleId(gatewayName: string, side?: HandleSide): string {
	return side ? `s:${gatewayName}@${side}` : `s:${gatewayName}`;
}

export function targetHandleId(gatewayName: string, side?: HandleSide): string {
	return side ? `t:${gatewayName}@${side}` : `t:${gatewayName}`;
}

export function platformHandleId(platformIndex: number): string {
	return `p:${platformIndex}`;
}

export function platformIndexFromHandleId(handleId: string | null | undefined): number | null {
	if (!handleId || !handleId.startsWith("p:")) {
		return null;
	}
	const index = Number(handleId.slice(2));
	return Number.isFinite(index) ? index : null;
}

export function gatewayFromHandleId(handleId: string | null | undefined): string | null {
	if (!handleId || handleId.length < 3) {
		return null;
	}
	const prefix = handleId.slice(0, 2);
	if (prefix !== "s:" && prefix !== "t:") {
		return null;
	}
	const body = handleId.slice(2);
	const at = body.lastIndexOf("@");
	const name = at === -1 ? body : body.slice(0, at);
	return name || null;
}


export type PlanetFooterNote = { text: string; title: string };

export function planetFooterNote(planets: readonly string[] | null | undefined): PlanetFooterNote | null {
	if (planets === null || planets === undefined) {
		return { text: "planets not reported",
			title: "This server has not reported its planets since the controller started, so other servers see no planets on it" };
	}
	if (planets.length === 0) return { text: "no planets", title: "This server reported no planets" };
	return null;
}

export interface TrafficPair<S> {
	key: string;
	sourceInstanceId: number;
	targetInstanceId: number;
	forward: boolean;
	reverse: boolean;
	ships: S[];
}

export function groupTraffic<S extends { sourceInstanceId: number; targetInstanceId: number }>(
	ships: readonly S[],
	drawnInstanceIds: ReadonlySet<number>,
): TrafficPair<S>[] {
	const pairs = new Map<string, TrafficPair<S>>();
	const pairFor = (sourceInstanceId: number, targetInstanceId: number) => {
		if (sourceInstanceId === targetInstanceId
			|| !drawnInstanceIds.has(sourceInstanceId) || !drawnInstanceIds.has(targetInstanceId)) {
			return null;
		}
		const key = sourceInstanceId <= targetInstanceId
			? `${sourceInstanceId}|${targetInstanceId}` : `${targetInstanceId}|${sourceInstanceId}`;
		let pair = pairs.get(key);
		if (!pair) {
			pair = { key, sourceInstanceId, targetInstanceId, forward: false, reverse: false, ships: [] };
			pairs.set(key, pair);
		}
		if (sourceInstanceId === pair.sourceInstanceId) {
			pair.forward = true;
		} else {
			pair.reverse = true;
		}
		return pair;
	};
	for (const ship of ships) {
		pairFor(ship.sourceInstanceId, ship.targetInstanceId)?.ships.push(ship);
	}
	return [...pairs.values()];
}


export const NODE_DIAMETER = 150;
export const CAPTION_HEIGHT = 76;
export { CAPTION_WIDTH };
export const INSTANCE_GAP = 70;
export const COLUMN_GAP = 90;


export const DIMMED_OPACITY = 0.12;

export type InstanceNodeData = {
	dimmed?: boolean;
	instanceId: number;
	instanceName: string;
	address: string;
	online: boolean;
	autoPause?: boolean;
	hostKey: string;
	hostName: string;
	platforms: PlatformLike[];
	platformError?: string | null;
	planets?: string[] | null;
	modPackId?: number | null;
};

export interface GraphNodeModel {
	id: string;
	type: "instance";
	position: { x: number; y: number };
	data: InstanceNodeData;
	style?: { opacity?: number };
	deletable: false;
}

export interface GraphHostModel {
	key: string;
	name: string;
	connected: boolean;
}

function isOnline(instance: InstanceLike): boolean {
	return Boolean(instance.connected) && instance.status === "running";
}

export function buildGraph(
	tree: TreeLike | null | undefined,
	hostFilter: string = ALL_HOSTS,
): {
	nodes: GraphNodeModel[];
	hosts: GraphHostModel[];
} {
	const columns: Array<{ key: string; name: string; connected: boolean; instances: InstanceLike[] }> = [];

	for (const host of [...(tree?.hosts || [])].sort((a, b) => String(a.hostName || "").localeCompare(String(b.hostName || "")))) {
		columns.push({
			key: String(host.hostId),
			name: host.hostName,
			connected: Boolean(host.connected),
			instances: [...(host.instances || [])].sort((a, b) => String(a.instanceName || "").localeCompare(String(b.instanceName || ""))),
		});
	}

	const unassigned = [...(tree?.unassignedInstances || [])].sort((a, b) =>
		String(a.instanceName || "").localeCompare(String(b.instanceName || "")),
	);
	if (unassigned.length) {
		columns.push({ key: UNASSIGNED_HOST_KEY, name: "Unassigned", connected: false, instances: unassigned });
	}

	const hosts: GraphHostModel[] = columns.map(column => ({
		key: column.key,
		name: column.name,
		connected: column.connected,
	}));
	const filtering = hostFilter !== ALL_HOSTS && hosts.some(host => host.key === hostFilter);

	const nodes: GraphNodeModel[] = [];
	const columnWidth = Math.max(NODE_DIAMETER, CAPTION_WIDTH);
	const columnPitch = columnWidth + COLUMN_GAP;
	const columnInset = Math.max(0, (columnWidth - NODE_DIAMETER) / 2);

	columns.forEach((column, columnIndex) => {
		column.instances.forEach((instance, index) => {
			const dimmed = filtering && column.key !== hostFilter;
			const platforms = (instance.platforms || [])
				.filter(platform => platform && platform.hasSpaceHub)
				.map(platform => ({
					...platform,
					forceName: platform.forceName || tree?.forceName || "player",
				}));
			nodes.push({
				id: instanceNodeId(instance.instanceId),
				type: "instance",
				deletable: false,
				position: {
					x: columnIndex * columnPitch + columnInset,
					y: index * (NODE_DIAMETER + CAPTION_HEIGHT + INSTANCE_GAP),
				},
				style: dimmed ? { opacity: DIMMED_OPACITY } : undefined,
				data: {
					dimmed,
					instanceId: instance.instanceId,
					instanceName: instance.instanceName,
					address: instance.address || "",
					online: isOnline(instance),
					autoPause: instance.autoPause === true,
					hostKey: column.key,
					hostName: column.name,
					platforms,
					platformError: instance.platformError ?? null,
					planets: instance.planets ?? null,
					modPackId: instance.modPackId ?? null,
				},
			});
		});
	});

	return { nodes, hosts };
}

export type PositionedNode = {
	id: string;
	position: { x: number; y: number };
	selected?: boolean;
	measured?: { width?: number; height?: number };
};

export function preservePositions<T extends PositionedNode>(
	previous: readonly PositionedNode[] | null | undefined,
	next: T[],
): T[] {
	if (!previous || previous.length === 0) {
		return next;
	}
	const byId = new Map(previous.map(node => [node.id, node]));
	return next.map(node => {
		const existing = byId.get(node.id);
		return existing ? {
			...node,
			position: existing.position,
			selected: existing.selected,
			measured: existing.measured,
		} : node;
	});
}
