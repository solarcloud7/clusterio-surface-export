import React, { useContext, useEffect, useState } from "react";
import { Badge, Tabs, Tooltip } from "antd";
import { WarningOutlined } from "@ant-design/icons";
import { ControlContext, PageHeader, PageLayout } from "@clusterio/web_ui";
import type { Control } from "@clusterio/web_ui";

import PerformanceTab from "./performance/PerformanceTab.js";
import TransactionLogsTab from "./logs/TransactionLogsTab.js";
import GatewayCanvas from "./gateway/GatewayCanvas.js";
import ImportModal from "./shared/ImportModal.js";
import FileProblems from "./shared/FileProblems.js";
import RecoveryWarnings from "./shared/RecoveryWarnings.js";
import QuarantinedPlatforms from "./gateway/QuarantinedPlatforms.js";
import { QuarantineContext, useLineageConflicts, useQuarantineKeys } from "./shared/lineage-conflicts.js";
import { LocationIconProvider } from "./shared/icons.js";
import SettingsTab from "./settings/SettingsTab.js";
import type { SurfaceExportPlugin, SurfaceExportState } from "./shared/view-models.js";
import type { LiveStatus } from "../shared/live-status.js";

function useSurfaceExportState(plugin: SurfaceExportPlugin) {
	const [state, setState] = useState<SurfaceExportState>(plugin.getState());

	useEffect(() => {
		function onUpdate() {
			setState(plugin.getState());
		}

		plugin.onUpdate(onUpdate);
		return () => plugin.offUpdate(onUpdate);
	}, [plugin]);

	return state;
}

const LIVE_STATUS_DISPLAY: Record<LiveStatus, { status: "success" | "processing" | "default" | "warning"; text: string; hint: string }> = {
	live: { status: "success", text: "live", hint: "Subscribed — the page updates on its own." },
	reconnecting: { status: "processing", text: "reconnecting", hint: "The controller connection dropped. Reconnecting; this page is not updating." },
	offline: { status: "default", text: "offline", hint: "The controller connection is closed. What you see is the last state received, not current." },
	degraded: { status: "warning", text: "not updating", hint: "Connected, but the live subscription failed. Retrying — what you see may be stale." },
};

function LiveStatusBadge({ state }: { state: SurfaceExportState }) {
	const display = LIVE_STATUS_DISPLAY[state.liveStatus];
	const hint = state.liveError ? `${display.hint} (${state.liveError})` : display.hint;
	return (
		<Tooltip title={hint}>
			<span data-testid="live-status" data-live-status={state.liveStatus} className="se-live-status">
				<Badge status={display.status} text={display.text} />
			</span>
		</Tooltip>
	);
}

export function SidebarLabel({ plugin }: { plugin: Pick<SurfaceExportPlugin, "getState" | "watchQuarantine"> }) {
	const read = () => plugin.getState().quarantine?.conflicts.length ?? 0;
	const [count, setCount] = useState(read);
	useEffect(() => plugin.watchQuarantine?.(() => setCount(read())) ?? undefined, [plugin]);
	return (
		<span data-testid="surface-export-sidebar">
			Surface Export
			{count > 0 && <Badge data-testid="surface-export-sidebar-alert" count={count} size="small" className="se-sidebar-badge"
				title={`${count} quarantined platform${count === 1 ? "" : "s"} waiting for a decision`} />}
		</span>
	);
}

// The sidebar link carries no tab, so the page reopens on the tab this browser had open last.
const LAST_TAB_KEY = "surface_export.last_tab";

function lastOpenTab(): string | null {
	try {
		return window.localStorage.getItem(LAST_TAB_KEY);
	} catch (err: unknown) {
		console.warn("surface_export: could not read the last open tab; opening Gateways", err);
		return null;
	}
}

function rememberOpenTab(key: string): void {
	try {
		window.localStorage.setItem(LAST_TAB_KEY, key);
	} catch (err: unknown) {
		console.warn("surface_export: could not remember the open tab; the page will reopen on Gateways", err);
	}
}

export default function SurfaceExportPage({ resolvePlugin }: { resolvePlugin: (control: Control) => SurfaceExportPlugin }) {
	const control = useContext(ControlContext);
	const plugin = resolvePlugin(control);
	const state = useSurfaceExportState(plugin);
	const [profiling, openProfiling] = useState(0);
	const [importModalOpen, setImportModalOpen] = useState(false);
	const quarantine = useLineageConflicts(plugin, state);
	const quarantinedKeys = useQuarantineKeys(quarantine.conflicts);
	const [activeTab, setActiveTab] = useState<string>(() => {
		const t = new URLSearchParams(window.location.search).get("tab") ?? lastOpenTab();
		return t && ["logs", "performance", "gateways", "settings"].includes(t) ? t : "gateways";
	});
	function handleTabChange(key: string) {
		setActiveTab(key);
		rememberOpenTab(key);
		const params = new URLSearchParams(window.location.search);
		params.set("tab", key);
		window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
	}
	const tabItems: Array<{ key: string; label: React.ReactNode; children: React.ReactNode }> = [];
	const quarantined = state.quarantine?.conflicts.length ?? 0;
	if (state.canViewLogs !== false) {
		tabItems.push({
			key: "logs",
			label: "Transaction Logs",
			children: <TransactionLogsTab plugin={plugin} state={state} onOpenImport={() => setImportModalOpen(true)} />,
		}, {
			key: "performance",
			label: "Performance",
			children: <PerformanceTab active={activeTab === "performance"} plugin={plugin} state={state} onSettings={() => { openProfiling(n => n + 1); handleTabChange("settings"); }} />,
		});
	}
	tabItems.push({
		key: "gateways",
		label: quarantined
			? <Tooltip title={`${quarantined} quarantined platform${quarantined === 1 ? "" : "s"} waiting for a decision`}>
				<span data-testid="gateways-tab-warning">Gateways <WarningOutlined className="se-tab-warning" /> <span className="se-tab-warning">{quarantined}</span></span>
			</Tooltip>
			: "Gateways",
		children: <QuarantineContext.Provider value={quarantinedKeys}>
			<RecoveryWarnings state={state} />
			<QuarantinedPlatforms plugin={plugin} state={state} view={quarantine} />
			<GatewayCanvas plugin={plugin} state={state} onOpenImport={() => setImportModalOpen(true)} />
		</QuarantineContext.Provider>,
	});

	tabItems.push({
		key: "settings",
		label: "Settings",
		children: <SettingsTab active={activeTab === "settings"} state={state} profiling={profiling}
			onPerformance={state.canViewLogs !== false ? () => handleTabChange("performance") : undefined} />,
	});
	const effectiveTab = tabItems.some(t => t.key === activeTab) ? activeTab : "gateways";

	useEffect(() => {
		document.body.classList.add("surface-export-page");
		return () => document.body.classList.remove("surface-export-page");
	}, []);

	return (
		<LocationIconProvider loader={plugin.getLocationIcon ? query => plugin.getLocationIcon!(query) : null}>
			<PageLayout nav={[]}>
				{}
				<PageHeader title="Surface Export" />
				<FileProblems state={state} />
				<Tabs
					activeKey={effectiveTab}
					onChange={handleTabChange}
					items={tabItems}
					tabBarExtraContent={<LiveStatusBadge state={state} />}
				/>
				<ImportModal
					open={importModalOpen}
					onClose={() => setImportModalOpen(false)}
					plugin={plugin}
					state={state}
				/>
			</PageLayout>
		</LocationIconProvider>
	);
}
