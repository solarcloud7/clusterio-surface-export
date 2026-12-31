import { MarkerType } from "@xyflow/react";
import type { Connection, Edge, Node } from "@xyflow/react";

import {
	DIMMED_OPACITY,
	gatewayFromHandleId,
	groupTraffic,
	instanceIdFromNodeId,
	instanceNodeId,
	platformIndexFromHandleId,
	sourceHandleId,
	targetHandleId,
} from "./gateway-graph.js";
import type { TrafficPair } from "./gateway-graph.js";
import { LINK_COLOUR } from "./gateway-colours.js";
import { parseLinkKey, parseLinkKeys } from "../../shared/gateway-links.js";
import type { GatewayLinkPair } from "../../shared/gateway-links.js";
import type { EdgeShape } from "./layout-store.js";
import { transientEdgeId } from "./transfer-motion.js";
import type { ShipTransfer } from "./transfer-motion.js";
import { ONE_GATE_NAME } from "../../shared/dto.js";
import { GATEWAY_EDGE_TYPE } from "./node-types.js";

export function miniMapNodeColor(node: Node) {
	return (node.data as { online?: boolean }).online ? "#1668dc" : "#5a5a5a";
}

export function connectionRefusal(link: Connection | Edge): string | null {
	const sourceInstanceId = instanceIdFromNodeId(link.source);
	const targetInstanceId = instanceIdFromNodeId(link.target);
	const fromPlatform = platformIndexFromHandleId(link.sourceHandle) != null;
	if (sourceInstanceId == null || targetInstanceId == null) {
		return "Could not read that connection — nothing was started or staged.";
	}
	if (sourceInstanceId === targetInstanceId) {
		return fromPlatform
			? "A platform cannot transfer to the instance it is already on."
			: "A server cannot be linked to itself.";
	}
	if (platformIndexFromHandleId(link.targetHandle) != null) {
		return "Drop it on the other server's Gateway, not on one of its platforms.";
	}
	if (fromPlatform) {
		return gatewayFromHandleId(link.targetHandle) != null ? null : "Drop a platform on a server's Gateway.";
	}
	if (gatewayFromHandleId(link.sourceHandle) == null || gatewayFromHandleId(link.targetHandle) == null) {
		return "Drag from one server's Gateway to another server's Gateway to link them.";
	}
	return null;
}

export function linkEdgePair(edge: Edge): GatewayLinkPair | null {
	return edge.id.startsWith("link:") ? parseLinkKey(edge.id.slice("link:".length)) : null;
}

export function buildCanvasEdges({
	graphNodes,
	ships,
	edgeShape,
	linkKeys,
	savedKeys,
	interactive,
}: {
	graphNodes: ReadonlyArray<{ id: string; data: Record<string, unknown> }>;
	ships: ReadonlyArray<ShipTransfer>;
	edgeShape: EdgeShape;
	linkKeys: readonly string[];
	savedKeys: readonly string[];
	interactive: boolean;
}): Edge[] {
	const focused = new Set(
		graphNodes.filter(node => !node.data.dimmed).map(node => instanceIdFromNodeId(node.id)),
	);
	const byInstance = new Map(graphNodes.map(node => [node.data.instanceId as number, node.data]));
	const dimStyle = (a: number, b: number) => (
		focused.has(a) || focused.has(b) ? undefined : { opacity: DIMMED_OPACITY }
	);
	const anchorGateway = ONE_GATE_NAME;

	const traffic = new Map(groupTraffic<ShipTransfer>([...ships], new Set(byInstance.keys()))
		.map(pair => [pair.key, pair]));
	const drawnIds = new Set(byInstance.keys());
	const linked = new Set(linkKeys);
	const pairs: Array<TrafficPair<ShipTransfer>> = [...traffic.values()];
	for (const [a, b] of parseLinkKeys([...linkKeys])) {
		const key = `${a}|${b}`;
		if (!traffic.has(key) && drawnIds.has(a) && drawnIds.has(b)) {
			pairs.push({ key, sourceInstanceId: a, targetInstanceId: b, forward: false, reverse: false, ships: [] });
		}
	}
	const reachable = { type: MarkerType.ArrowClosed, color: LINK_COLOUR };

	return pairs.map(pair => {
		const isLinked = linked.has(pair.key);
		if (pair.ships.length === 0) {
			const unsaved = !savedKeys.includes(pair.key);
			return {
				id: `link:${pair.key}`,
				source: instanceNodeId(pair.sourceInstanceId),
				sourceHandle: sourceHandleId(anchorGateway),
				target: instanceNodeId(pair.targetInstanceId),
				targetHandle: targetHandleId(anchorGateway),
				type: GATEWAY_EDGE_TYPE,
				deletable: interactive,
				selectable: interactive,
				style: {
					...(dimStyle(pair.sourceInstanceId, pair.targetInstanceId) ?? { opacity: unsaved ? 1 : 0.45 }),
					...(unsaved ? { strokeDasharray: "2 4" } : {}),
				},
				markerEnd: reachable,
				markerStart: reachable,
				data: { colour: LINK_COLOUR, shape: edgeShape, sourceInstanceId: pair.sourceInstanceId, transfers: [] },
			};
		}
		return {
			id: transientEdgeId(pair.key),
			source: instanceNodeId(pair.sourceInstanceId),
			sourceHandle: sourceHandleId(anchorGateway),
			target: instanceNodeId(pair.targetInstanceId),
			targetHandle: targetHandleId(anchorGateway),
			type: GATEWAY_EDGE_TYPE,
			deletable: false,
			selectable: false,
			style: {
				...dimStyle(pair.sourceInstanceId, pair.targetInstanceId),
				strokeDasharray: "6 4",
			},
			markerEnd: pair.forward || isLinked ? reachable : undefined,
			markerStart: pair.reverse || isLinked ? reachable : undefined,
			data: {
				transient: true,
				colour: LINK_COLOUR,
				shape: edgeShape,
				sourceInstanceId: pair.sourceInstanceId,
				transfers: pair.ships,
			},
		};
	});
}
