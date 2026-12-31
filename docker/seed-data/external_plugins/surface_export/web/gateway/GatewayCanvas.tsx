import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Empty, Spin, message as antMessage } from "antd";
import { LockOutlined, UnlockOutlined } from "@ant-design/icons";
import { Background, ControlButton, Controls, MiniMap, ConnectionMode, ReactFlow, useEdgesState, useNodesState } from "@xyflow/react";
import type { Connection, Edge, FinalConnectionState, FitViewOptions, Node } from "@xyflow/react";
import { useAccount } from "@clusterio/web_ui";

import "@xyflow/react/dist/style.css";

import { PERMISSIONS } from "../../messages.js";
import {
	ALL_HOSTS,
	CAPTION_HEIGHT,
	CAPTION_WIDTH,
	NODE_DIAMETER,
	buildGraph,
	instanceIdFromNodeId,
	platformIndexFromHandleId,
	preservePositions,
} from "./gateway-graph.js";
import { appliedLinkKeys, linkKey, parseLinkKeys, pendingLinkChanges, stageLinkEdits } from "../../shared/gateway-links.js";
import type { GatewayLinkPair } from "../../shared/gateway-links.js";
import { CONTROLLER_PROBLEM, requestFailure } from "../request-failure.js";
import { getErrorMessage } from "../utils.js";
import type { PlatformLike } from "./gateway-graph.js";
import { NodeActionsContext, ShowPlanetsContext, platformActionKey } from "./node-actions.js";
import {
	applySavedLayout, clearLayout, loadEdgeShape, loadLayout, loadShowPlanets, saveEdgeShape, saveLayout, saveShowPlanets,
} from "./layout-store.js";
import type { EdgeShape } from "./layout-store.js";
import { noteLiveSeen, noteTerminalSeen, shipExpiryMs, shipPhaseFor, shipsInFlight } from "./transfer-motion.js";
import { CANVAS_EDGE_TYPES, CANVAS_NODE_TYPES } from "./node-types.js";
import { buildCanvasEdges, connectionRefusal, linkEdgePair, miniMapNodeColor } from "./canvas-edges.js";
import { CanvasLegendPanel, CanvasTopLeftPanel, CanvasTopRightPanel } from "./CanvasToolbar.js";
import ConnectionLine from "./ConnectionLine.js";
import TransferModal from "../TransferModal.js";
import { exportPlatformToDownload } from "../platform-actions.js";
import type { PlatformActionSource } from "../platform-actions.js";
import type { SurfaceExportPlugin, SurfaceExportState } from "../view-models.js";

export default function GatewayCanvas({ plugin, state, onOpenImport }: {
	plugin: SurfaceExportPlugin;
	state: SurfaceExportState;
	onOpenImport: () => void;
}) {
	const account = useAccount();
	const canEdit = account.hasPermission(PERMISSIONS.TRANSFER_EXPORTS) === true;
	const [locked, setLocked] = useState(false);
	const interactive = canEdit && !locked;

	const [hostFilter, setHostFilter] = useState<string>(ALL_HOSTS);
	const [transfer, setTransfer] = useState<
		{ source: PlatformActionSource; presetTargetInstanceId: number | null } | null
	>(null);
	const [exportingKey, setExportingKey] = useState<string | null>(null);
	const [showPlanets, setShowPlanets] = useState<boolean>(loadShowPlanets);
	const changeShowPlanets = useCallback((show: boolean) => {
		setShowPlanets(show);
		saveShowPlanets(show);
	}, []);
	const [edgeShape, setEdgeShape] = useState<EdgeShape>(loadEdgeShape);
	const changeEdgeShape = useCallback((shape: EdgeShape) => {
		setEdgeShape(shape);
		saveEdgeShape(shape);
	}, []);

	const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
	const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

	const savedLayout = useRef(loadLayout());
	const flow = useRef<{
		fitView: (options?: FitViewOptions) => void;
		setCenter?: (x: number, y: number, options?: { zoom?: number; duration?: number }) => void;
	} | null>(null);
	const [fitRequest, setFitRequest] = useState(0);

	const onNodeDragStop = useCallback(() => {
		setNodes(current => {
			saveLayout(current);
			savedLayout.current = Object.fromEntries(current.map(node => [node.id, { ...node.position }]));
			return current;
		});
	}, [setNodes]);

	const tree = state?.tree;
	const [links, setLinks] = useState<GatewayLinkPair[] | null>(null);
	const [linkError, setLinkError] = useState<string | null>(null);
	const [linksNotLoaded, setLinksNotLoaded] = useState(false);
	const [edits, setEdits] = useState<ReadonlyMap<string, boolean>>(() => new Map());
	const [saving, setSaving] = useState(false);
	const [listingRequest, setListingRequest] = useState(0);
	useEffect(() => {
		let cancelled = false;
		plugin.getGatewayLinks?.().then(listing => {
			if (cancelled) return;
			setLinks(listing.links || []);
			setLinkError(listing.linkError ?? null);
			setLinksNotLoaded(false);
		}).catch((err: unknown) => {
			console.warn("surface_export: could not read the gateway links", err);
			if (!cancelled) setLinksNotLoaded(true);
		});
		return () => { cancelled = true; };
	}, [plugin, tree?.revision, listingRequest]);

	const savedKeys = useMemo(() => [...new Set((links ?? []).map(([a, b]) => linkKey(a, b)))], [links]);
	const linkKeys = useMemo(() => appliedLinkKeys(savedKeys, edits), [edits, savedKeys]);
	const pending = useMemo(() => pendingLinkChanges(savedKeys, edits), [edits, savedKeys]);
	const pendingCount = pending.link.length + pending.unlink.length;
	const stageLinks = useCallback((pairs: ReadonlyArray<readonly [number, number]>, linked: boolean) => {
		setEdits(current => stageLinkEdits(current, pairs, linked));
	}, []);

	const graph = useMemo(() => buildGraph(tree, hostFilter), [tree, hostFilter]);

	const fitViewOptions = useMemo((): FitViewOptions => {
		const breathingRoom = 12;
		const px = (value: number): `${number}px` => `${Math.round(value)}px`;
		return {
			maxZoom: 1,
			padding: {
				x: px((CAPTION_WIDTH - NODE_DIAMETER) / 2 + breathingRoom),
				top: px(CAPTION_HEIGHT + breathingRoom),
				bottom: px(breathingRoom),
			},
		};
	}, []);

	useEffect(() => {
		if (fitRequest) {
			flow.current?.fitView({ ...fitViewOptions, duration: 300 });
		}
	}, [fitRequest]);

	const resetLayout = useCallback(() => {
		clearLayout();
		savedLayout.current = {};
		setNodes(graph.nodes as unknown as Node[]);
		setFitRequest(request => request + 1);
	}, [graph, setNodes]);

	const focusNode = useCallback((nodeId: string) => {
		setNodes(current => current.map(node => ({ ...node, selected: node.id === nodeId })));
		const target = nodes.find(node => node.id === nodeId);
		if (target) {
			flow.current?.setCenter?.(
				target.position.x + NODE_DIAMETER / 2,
				target.position.y + NODE_DIAMETER / 2,
				{ zoom: 1.2, duration: 400 },
			);
		}
	}, [nodes, setNodes]);

	const [shipClock, setShipClock] = useState(() => Date.now());
	const ships = useMemo(
		() => shipsInFlight(state?.transferSummaries, shipClock),
		[state?.transferSummaries, shipClock],
	);

	useEffect(() => {
		const now = Date.now();
		for (const ship of ships) {
			if (shipPhaseFor(ship)?.terminal) {
				noteTerminalSeen(ship.transferId, now);
			} else {
				noteLiveSeen(ship.transferId);
			}
		}
		const expiries = ships.map(ship => shipExpiryMs(ship, now)).filter((at): at is number => at !== null);
		if (!expiries.length) {
			return undefined;
		}
		const wakeIn = Math.max(0, Math.min(...expiries) - Date.now()) + 50;
		const timer = setTimeout(() => setShipClock(Date.now()), wakeIn);
		return () => clearTimeout(timer);
	}, [ships]);

	useEffect(() => {
		setNodes(previous => preservePositions(
			previous,
			applySavedLayout(graph.nodes as unknown as Node[], savedLayout.current),
		));
		setEdges(() => buildCanvasEdges({
			graphNodes: graph.nodes,
			ships,
			edgeShape,
			linkKeys,
			savedKeys,
			interactive,
		}));
	}, [graph, ships, edgeShape, linkKeys, savedKeys, interactive, setNodes, setEdges]);

	const nodeActions = useMemo(() => ({
		exportingKey,
		onExport: (source: PlatformActionSource) => {
			setExportingKey(platformActionKey(source.instanceId, source.platformIndex));
			void exportPlatformToDownload(plugin, source).finally(() => setExportingKey(null));
		},
		onTransfer: (source: PlatformActionSource, presetTargetInstanceId: number | null) =>
			setTransfer({ source, presetTargetInstanceId }),
	}), [exportingKey, plugin]);

	const effectiveHostFilter = graph.hosts.some(host => host.key === hostFilter) ? hostFilter : ALL_HOSTS;

	const platformOptions = useMemo(() => graph.nodes.flatMap(node => {
		const instanceName = String(node.data.instanceName || node.id);
		return ((node.data.platforms || []) as PlatformLike[]).map(platform => ({
			value: `${node.id}:${platform.platformIndex}`,
			label: `${platform.platformName || `platform ${platform.platformIndex}`} — ${instanceName}`,
		}));
	}), [graph]);

	const platformFromHandle = useCallback((nodeId: string | null | undefined, handleId: string | null | undefined) => {
		const platformIndex = platformIndexFromHandleId(handleId);
		const instanceId = instanceIdFromNodeId(nodeId);
		if (platformIndex == null || instanceId == null) {
			return null;
		}
		const node = graph.nodes.find(candidate => candidate.id === nodeId);
		if (!node) {
			return null;
		}
		const platforms = (node.data.platforms || []) as PlatformLike[];
		const platform = platforms.find(candidate => candidate.platformIndex === platformIndex);
		return platform ? { platform, instanceId, instanceName: String(node.data.instanceName || "") } : null;
	}, [graph]);

	const isValidConnection = useCallback(
		(link: Connection | Edge) => connectionRefusal(link) === null,
		[],
	);

	const onConnect = useCallback((connection: Connection) => {
		const dragged = platformFromHandle(connection.source, connection.sourceHandle);
		if (dragged) {
			const targetInstanceId = instanceIdFromNodeId(connection.target);
			if (targetInstanceId == null) {
				antMessage.error("Could not read the destination — no transfer was started.", 6);
				return;
			}
			setTransfer({
				source: {
					instanceId: dragged.instanceId,
					instanceName: dragged.instanceName,
					platformUid: dragged.platform.platformUid,
					platformIndex: dragged.platform.platformIndex,
					platformName: dragged.platform.platformName,
					forceName: dragged.platform.forceName || "player",
				},
				presetTargetInstanceId: targetInstanceId,
			});
			return;
		}
		const sourceInstanceId = instanceIdFromNodeId(connection.source);
		const targetInstanceId = instanceIdFromNodeId(connection.target);
		const refusal = connectionRefusal(connection);
		if (refusal || sourceInstanceId == null || targetInstanceId == null) {
			antMessage.warning({ content: refusal ?? "Could not read that connection — nothing was staged.", key: "canvas-refusal", duration: 6 });
			return;
		}
		stageLinks([[sourceInstanceId, targetInstanceId]], true);
	}, [platformFromHandle, stageLinks]);

	const onConnectEnd = useCallback((_event: MouseEvent | TouchEvent, connection: FinalConnectionState) => {
		if (connection.isValid) {
			return;
		}
		const { fromNode, toNode, fromHandle, toHandle } = connection;
		if (!fromNode || !toNode || !fromHandle || !toHandle) {
			return;
		}
		const refusal = connectionRefusal({
			source: fromNode.id,
			sourceHandle: fromHandle.id ?? null,
			target: toNode.id,
			targetHandle: toHandle.id ?? null,
		});
		if (refusal) {
			antMessage.warning({ content: refusal, key: "canvas-refusal", duration: 6 });
		}
	}, []);

	const onEdgeClick = useCallback((_event: React.MouseEvent, edge: Edge) => {
		const linkedPair = linkEdgePair(edge);
		antMessage.info({
			content: linkedPair
				? `These servers are linked: platforms on either can travel to the other.${interactive ? " Press Delete to unlink them." : ""}`
				: "That is a transfer in flight — the line clears itself when it finishes.",
			key: "canvas-edge-click", duration: 4,
		});
	}, [interactive]);

	const onEdgesDelete = useCallback((deleted: Edge[]) => {
		if (!interactive) {
			return;
		}
		const pairs = deleted.map(linkEdgePair).filter((pair): pair is GatewayLinkPair => pair !== null);
		if (pairs.length) {
			stageLinks(pairs, false);
		}
	}, [interactive, stageLinks]);

	const selectedInstanceIds = useMemo(
		() => nodes.filter(node => node.selected)
			.map(node => instanceIdFromNodeId(node.id))
			.filter((id): id is number => id !== null),
		[nodes],
	);

	const bulkLink = useCallback((linked: boolean) => {
		const pairs: Array<[number, number]> = [];
		for (let a = 0; a < selectedInstanceIds.length; a += 1) {
			for (let b = a + 1; b < selectedInstanceIds.length; b += 1) {
				pairs.push([selectedInstanceIds[a], selectedInstanceIds[b]]);
			}
		}
		stageLinks(pairs, linked);
	}, [selectedInstanceIds, stageLinks]);

	const save = useCallback(async () => {
		if (!plugin.setGatewayLinks || !pendingCount) {
			return;
		}
		setSaving(true);
		try {
			const response = await plugin.setGatewayLinks({ link: pending.link, unlink: pending.unlink });
			if (!response.success) {
				antMessage.error(`The gateway links were not saved: ${response.error || "the controller gave no reason"}`, 12);
				return;
			}
			const saved = new Set(savedKeys);
			for (const [a, b] of pending.link) saved.add(linkKey(a, b));
			for (const [a, b] of pending.unlink) saved.delete(linkKey(a, b));
			setLinks(parseLinkKeys([...saved]));
			setEdits(new Map());
			setListingRequest(request => request + 1);
			if (response.error) {
				antMessage.warning(response.error, 15);
				return;
			}
			antMessage.success(`Saved ${pendingCount} link change${pendingCount === 1 ? "" : "s"}.`, 4);
		} catch (err: unknown) {
			console.warn("surface_export: the change of the gateway links has no result", err);
			const failure = requestFailure(err);
			if (failure === "refused") {
				antMessage.error(`The gateway links were not saved: ${getErrorMessage(err)}`, 12);
				return;
			}
			antMessage.warning(`${failure === "controller" ? CONTROLLER_PROBLEM : "The answer of the controller was lost."} `
				+ "It is unknown whether the gateway links were changed, so the page reads them again. If your change is still offered for saving, save it again.", 15);
			setListingRequest(request => request + 1);
		} finally {
			setSaving(false);
		}
	}, [plugin, pending, pendingCount, savedKeys]);

	const revert = useCallback(() => setEdits(new Map()), []);

	if (state?.loadingTree && !nodes.length) {
		return <Spin style={{ margin: "24px auto", display: "block" }} />;
	}

	return (
		<NodeActionsContext.Provider value={nodeActions}><ShowPlanetsContext.Provider value={showPlanets}>
		{state?.treeError ? <Alert data-testid="servers-not-loaded" style={{ marginBottom: 16 }} type="error" showIcon
			message="The servers could not be loaded"
			description={`${nodes.length ? "What you see may be out of date. " : ""}Check that the controller is running, then try again.`}
			action={plugin.refreshSnapshots && <Button onClick={() => void plugin.refreshSnapshots!()}>Try again</Button>} /> : null}
		{linksNotLoaded ? <Alert data-testid="links-not-loaded" style={{ marginBottom: 16 }} type="error" showIcon
			message="The links between the servers could not be loaded"
			description={links ? "The map shows the links as they were read last. They may be out of date." : "The map shows no links, but there may be some."}
			action={<Button onClick={() => setListingRequest(request => request + 1)}>Try again</Button>} /> : null}
		<div className="surface-export-canvas">
			{!nodes.length ? (
				state?.treeError ? null : <Empty description="No instances available — gateways can't be shown until the platform tree loads." />
			) : (
				<ReactFlow
					nodes={nodes}
					edges={edges}
					onNodesChange={onNodesChange}
					onEdgesChange={onEdgesChange}
					onConnect={onConnect}
					onConnectEnd={onConnectEnd}
					isValidConnection={isValidConnection}
					onEdgeClick={onEdgeClick}
					onEdgesDelete={onEdgesDelete}
					onNodeDragStop={onNodeDragStop}
					onInit={instance => { flow.current = instance as unknown as typeof flow.current; }}
					nodeTypes={CANVAS_NODE_TYPES}
					edgeTypes={CANVAS_EDGE_TYPES}
					connectionLineComponent={ConnectionLine}
					connectionMode={ConnectionMode.Strict}
					nodesConnectable={interactive}
					edgesFocusable={false}
					nodesDraggable={!locked}
					elementsSelectable
					multiSelectionKeyCode={["Control", "Meta"]}
					deleteKeyCode={interactive ? ["Backspace", "Delete"] : null}
					colorMode="dark"
					fitView
					fitViewOptions={fitViewOptions}
					minZoom={0.2}
				>
					<Background />
					<Controls showInteractive={false}>
						<ControlButton
							onClick={() => setLocked(!locked)}
							title={locked
								? "Unlock the canvas — allow dragging servers and platforms"
								: "Lock the canvas — no dragging servers or platforms"}
							aria-label={locked ? "unlock the canvas" : "lock the canvas"}
							data-testid="canvas-lock"
							data-locked={locked ? "true" : "false"}
						>
							{locked ? <LockOutlined style={{ color: "#fa8c16" }} /> : <UnlockOutlined />}
						</ControlButton>
					</Controls>
					<MiniMap
						pannable
						zoomable
						nodeColor={miniMapNodeColor}
						maskColor="rgba(0, 0, 0, 0.6)"
						nodeBorderRadius={20}
					/>
					<CanvasTopLeftPanel
						effectiveHostFilter={effectiveHostFilter}
						hosts={graph.hosts}
						nodes={graph.nodes}
						platformOptions={platformOptions}
						edgeShape={edgeShape}
						showPlanets={showPlanets}
						onHostFilterChange={setHostFilter}
						onFocusNode={focusNode}
						onEdgeShapeChange={changeEdgeShape}
						onShowPlanetsChange={changeShowPlanets}
						onResetLayout={resetLayout}
						onOpenImport={onOpenImport}
					/>
					<CanvasLegendPanel />
					<CanvasTopRightPanel
						linkError={linkError}
						canEdit={canEdit}
						interactive={interactive}
						editsSize={edits.size}
						selectedCount={selectedInstanceIds.length}
						pendingCount={pendingCount}
						saving={saving}
						onBulkLink={bulkLink}
						onRevert={revert}
						onSave={() => void save()}
					/>
				</ReactFlow>
			)}
			<TransferModal
				source={transfer?.source ?? null}
				presetTargetInstanceId={transfer?.presetTargetInstanceId ?? null}
				onClose={() => setTransfer(null)}
				plugin={plugin}
				state={state}
				links={links ?? undefined}
			/>
		</div>
		</ShowPlanetsContext.Provider></NodeActionsContext.Provider>
	);
}
