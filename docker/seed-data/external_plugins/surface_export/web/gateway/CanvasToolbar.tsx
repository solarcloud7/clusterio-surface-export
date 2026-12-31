import { Button, Select, Space, Switch, Tooltip, Typography } from "antd";
import { ReloadOutlined, UploadOutlined } from "@ant-design/icons";
import { Panel } from "@xyflow/react";

import { ALL_HOSTS } from "./gateway-graph.js";
import { EDGE_SHAPES, type EdgeShape } from "./layout-store.js";
import { SHIP_LEGEND } from "./transfer-motion.js";
import AutoPauseIcon, { AUTO_PAUSE_LABEL } from "./AutoPauseIcon.js";

const { Text } = Typography;

export function CanvasTopLeftPanel({
	effectiveHostFilter,
	hosts,
	nodes,
	platformOptions,
	edgeShape,
	showPlanets,
	onHostFilterChange,
	onFocusNode,
	onEdgeShapeChange,
	onShowPlanetsChange,
	onResetLayout,
	onOpenImport,
}: {
	effectiveHostFilter: string;
	hosts: ReadonlyArray<{ key: string; name: string }>;
	nodes: ReadonlyArray<{ id: string; data: { instanceName?: unknown } }>;
	platformOptions: ReadonlyArray<{ value: string; label: string }>;
	edgeShape: EdgeShape;
	showPlanets: boolean;
	onHostFilterChange: (host: string) => void;
	onFocusNode: (nodeId: string) => void;
	onEdgeShapeChange: (shape: EdgeShape) => void;
	onShowPlanetsChange: (show: boolean) => void;
	onResetLayout: () => void;
	onOpenImport: () => void;
}) {
	return (
		<Panel position="top-left" style={{ maxWidth: "calc(100% - 260px)" }}>
			<Space size="small" wrap>
				<Select
					size="small"
					value={effectiveHostFilter}
					onChange={onHostFilterChange}
					popupMatchSelectWidth={false}
					style={{ minWidth: 160 }}
					options={[
						{ value: ALL_HOSTS, label: "All hosts" },
						...hosts.map(host => ({ value: host.key, label: host.name })),
					]}
				/>
				<Select
					size="small"
					showSearch
					allowClear
					value={null}
					placeholder="Find an instance"
					style={{ minWidth: 190 }}
					popupMatchSelectWidth={false}
					filterOption={(input, option) =>
						String(option?.label ?? "").toLowerCase().includes(input.toLowerCase())
					}
					options={nodes.map(node => ({
						value: node.id,
						label: String(node.data.instanceName || node.id),
					}))}
					onChange={value => value && onFocusNode(String(value))}
				/>
				<Select
					size="small"
					showSearch
					allowClear
					value={null}
					placeholder="Find a platform"
					style={{ minWidth: 190 }}
					popupMatchSelectWidth={false}
					filterOption={(input, option) =>
						String(option?.label ?? "").toLowerCase().includes(input.toLowerCase())
					}
					options={[...platformOptions]}
					onChange={value => value && onFocusNode(String(value).split(":").slice(0, -1).join(":"))}
				/>
				<Tooltip title="The shape traffic lines are drawn with">
					<Select
						size="small"
						value={edgeShape}
						style={{ minWidth: 110 }}
						popupMatchSelectWidth={false}
						onChange={onEdgeShapeChange}
						options={EDGE_SHAPES.map(shape => ({ value: shape, label: shape }))}
					/>
				</Tooltip>
				<Tooltip title="Show each server's active planets under its Gateway">
					<Space size={4}>
						<Switch size="small" checked={showPlanets} onChange={onShowPlanetsChange} aria-label="Show planets" />
						<Text type="secondary" style={{ fontSize: 12 }}>Planets</Text>
					</Space>
				</Tooltip>
				<Tooltip title="Forget the saved positions and frame every instance">
					<Button size="small" icon={<ReloadOutlined />} onClick={onResetLayout}>Reset</Button>
				</Tooltip>
				<Tooltip title="Import a platform from a JSON export file">
					<Button size="small" icon={<UploadOutlined />} onClick={onOpenImport}>Import</Button>
				</Tooltip>
			</Space>
		</Panel>
	);
}

export function CanvasLegendPanel() {
	return (
		<Panel position="bottom-center" className="surface-export-legend">
			{SHIP_LEGEND.map(entry => (
				<span key={entry.tone} className="surface-export-legend-item">
					<span className={`surface-export-legend-dot surface-export-ship-${entry.tone}`} />
					{entry.label}
				</span>
			))}
			<span className="surface-export-legend-item surface-export-legend-autopause"
				title="This server stops while no players are online; transfers, imports and exports are refused">
				<AutoPauseIcon size={14} />
				{AUTO_PAUSE_LABEL}
			</span>
		</Panel>
	);
}

export function CanvasTopRightPanel({
	linkError,
	canEdit,
	interactive,
	editsSize,
	selectedCount,
	pendingCount,
	saving,
	onBulkLink,
	onRevert,
	onSave,
}: {
	linkError: string | null;
	canEdit: boolean;
	interactive: boolean;
	editsSize: number;
	selectedCount: number;
	pendingCount: number;
	saving: boolean;
	onBulkLink: (linked: boolean) => void;
	onRevert: () => void;
	onSave: () => void;
}) {
	return (
		<Panel position="top-right">
			{linkError ? (
				<Text type="danger" style={{ fontSize: 12, display: "block", maxWidth: 260, textAlign: "right" }}>{linkError}</Text>
			) : null}
			{canEdit && (editsSize > 0 || (interactive && selectedCount >= 2)) ? (
				<Space size="small" wrap style={{ justifyContent: "flex-end", display: "flex", marginBottom: 4 }}>
					{interactive && selectedCount >= 2 ? (
						<>
							<Tooltip title="Link every selected server to every other one">
								<Button size="small" onClick={() => onBulkLink(true)}>Link selected</Button>
							</Tooltip>
							<Tooltip title="Remove the links between the selected servers">
								<Button size="small" onClick={() => onBulkLink(false)}>Unlink selected</Button>
							</Tooltip>
						</>
					) : null}
					{editsSize > 0 ? <Button size="small" onClick={onRevert} disabled={saving}>Revert</Button> : null}
					{pendingCount > 0 ? (
						<Button size="small" type="primary" loading={saving} onClick={onSave}>
							{`Save ${pendingCount} link change${pendingCount === 1 ? "" : "s"}`}
						</Button>
					) : null}
				</Space>
			) : null}
			<Text type="secondary" style={{ fontSize: 12, display: "block", maxWidth: 220, textAlign: "right" }}>
				{canEdit
					? "linked servers reach each other · drag from one Gateway to another to link them · select a link and press Delete to unlink · drag a platform onto a server to transfer it"
					: "linked servers reach each other · read-only"}
			</Text>
		</Panel>
	);
}
