import { useContext, useEffect, useState } from "react";
import { Alert, Button, Form, InputNumber, Select, Spin, Switch, Tooltip, Typography } from "antd";
import { CheckCircleOutlined, ClockCircleOutlined, DatabaseOutlined, InfoCircleOutlined, RightOutlined, TeamOutlined } from "@ant-design/icons";
import { ControlContext, useAccount } from "@clusterio/web_ui";
import { Config, ConfigAccess, ControllerConfig, ControllerConfigGetRequest, ControllerConfigSetRequest } from "@clusterio/lib";
import { getErrorMessage } from "./utils.js";
import "./settings.css";
import type { InstanceNodeModel, SurfaceExportState } from "./view-models.js";
import InstanceSettings from "./InstanceSettings.js";

const fields = [
	{ name: "surface_export.platform_source_of_truth", label: "Platform source of truth", group: "recovery", unit: "", help: "Choose how to handle platforms restored by loading an older save. Active and unresolved transfers remain protected, and a copy that another server still holds is quarantined, in both modes.", applies: "Takes effect when each instance restarts.", min: 0 },
	{ name: "surface_export.transaction_log_detail_entries", group: "records", unit: "transfers", help: "Keep step timings and audit evidence for this many transfers. Failed transfers take priority; older transfers keep their summary and outcome.", applies: "Takes effect at the next log trim.", min: 10, max: 5000 },
	{ name: "surface_export.max_storage_size", group: "records", unit: "files", help: "Keep this many platform files available to download. The oldest file is removed when the limit is reached. Transfer logs are separate.", applies: "Takes effect on the next stored export.", min: 1 },
	{ name: "surface_export.transfer_validation_timeout_seconds", label: "Check delayed job status after", group: "recovery", unit: "seconds", help: "Check Lua job progress after this wait. Queued or delayed work remains pending; this does not cancel the transfer.", applies: "Takes effect on the next transfer.", min: 5, max: 120 },
	{ name: "surface_export.passenger_carry_armor", group: "passengers", kind: "boolean", unit: "", help: "Players aboard a platform that transfers through a gateway take the armor they wear. Off: the armor stays on their body on the old server.", applies: "Takes effect on the next transfer.", min: 0 },
	{ name: "surface_export.passenger_carry_inventory", group: "passengers", kind: "boolean", unit: "", help: "Players aboard also take their main inventory, weapons, ammunition and logistic trash. Off: these stay on their body on the old server.", applies: "Takes effect on the next transfer.", min: 0 },
];

const groups = [
	{ id: "records", title: "Transfer records", icon: <DatabaseOutlined /> },
	{ id: "recovery", title: "Transfer recovery", icon: <ClockCircleOutlined /> },
	{ id: "passengers", title: "Gateway passengers", icon: <TeamOutlined /> },
];

type Values = Record<string, ReturnType<ControllerConfig["get"]>>;

/** Which mode a server really uses. It takes a changed setting only when it starts. */
export function appliedMode({ status, connected, recovery }: Pick<InstanceNodeModel, "status" | "connected" | "recovery">, configured: unknown): string {
	if (status !== "running" || !connected) return "applied mode unverified";
	const waiting = recovery?.waitingForController ? " · waiting for the controller" : "";
	if (!recovery?.mode) return `applied mode unverified${waiting}`;
	return `${recovery.mode === "save_game" ? "Save game" : "Plugin history"} applied${recovery.mode !== configured ? " · restart required" : ""}${
		waiting || (recovery.state !== "ready" ? " · recovery not ready" : "")}`;
}

export default function SettingsTab({ active, state }: { active: boolean; state?: SurfaceExportState }) {
	const control = useContext(ControlContext);
	const account = useAccount();
	const canRead = account.hasPermission("core.controller.get_config") === true;
	const canWrite = account.hasPermission("core.controller.update_config") === true;
	const [form] = Form.useForm<Values>();
	const [config, setConfig] = useState<Config<Values> | null>(null);
	const [saved, setSaved] = useState<Values>({});
	const [dirty, setDirty] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState("");
	const instances = [...(state?.tree?.hosts.flatMap(host => host.instances) || []), ...(state?.tree?.unassignedInstances || [])];

	function acceptConfig(next: Config<Values>) {
		const values: Values = {};
		for (const field of fields) {
			if (next.canAccess(field.name, ConfigAccess.read)) values[field.name] = next.get(field.name);
		}
		setConfig(next);
		setSaved(values);
		form.setFieldsValue(values);
		setDirty(false);
	}

	useEffect(() => {
		if (!active || !canRead || dirty) return;
		let cancelled = false;
		setBusy(true);
		setError(null);
		control.send(new ControllerConfigGetRequest()).then(serialized => {
			if (!cancelled) acceptConfig(ControllerConfig.fromJSON(serialized, "control") as unknown as Config<Values>);
		}).catch((err: unknown) => {
			if (!cancelled) setError(getErrorMessage(err, "Could not load controller settings."));
		}).finally(() => { if (!cancelled) setBusy(false); });
		return () => { cancelled = true; };
	}, [control, active, canRead]);

	async function save(values: Values) {
		if (!canWrite || !config || busy) return;
		const changes: Record<string, string> = {};
		for (const field of fields) {
			if (config.canAccess(field.name, ConfigAccess.write) && values[field.name] !== saved[field.name]) {
				changes[field.name] = String(values[field.name]);
			}
		}
		if (!Object.keys(changes).length) return;
		setBusy(true);
		setError(null);
		setNotice("");
		try {
			await control.send(new ControllerConfigSetRequest(changes));
			const serialized = await control.send(new ControllerConfigGetRequest());
			acceptConfig(ControllerConfig.fromJSON(serialized, "control") as unknown as Config<Values>);
			setNotice("Settings saved.");
		} catch (err: unknown) {
			return setError(getErrorMessage(err, "Could not save or verify controller settings. Reload to check the stored values."));
		} finally { setBusy(false); }
	}

	return <section className="se-settings" aria-label="Surface Export settings">
		<header className="se-settings-header"><Typography.Title level={3}>Settings</Typography.Title></header>
		<div className="se-settings-layout">
			<section className="se-settings-controller" aria-labelledby="se-settings-cluster-title">
				<header className="se-settings-instances-header"><Typography.Title level={4} id="se-settings-cluster-title">Cluster settings</Typography.Title></header>
				{!canRead ? <Alert type="info" message="Controller settings require permission to view controller configuration." /> : <>
					{error && <Alert type="error" showIcon message={error} />}
					{!canWrite && <Alert type="info" message="Read only. Saving requires permission to update controller configuration." />}
					{busy && !config && <Spin aria-label="Loading controller settings" />}
					{config && <Form form={form} layout="vertical" requiredMark={false} onFinish={save} disabled={busy || !canWrite}
						onValuesChange={(_, values: Values) => { setDirty(fields.some(field => values[field.name] !== saved[field.name])); setNotice(""); }}>
						<div className="se-settings-editor">
							{groups.map(group => {
								const visibleFields = fields.filter(field => field.group === group.id && config.canAccess(field.name, ConfigAccess.read));
								if (!visibleFields.length) return null;
								return <section className="se-settings-group" key={group.id} aria-labelledby={`se-settings-${group.id}`}>
									<header className="se-settings-group-header">
										<span className="se-settings-group-icon" aria-hidden="true">{group.icon}</span>
										<Typography.Title level={4} id={`se-settings-${group.id}`}>{group.title}</Typography.Title>
									</header>
									{visibleFields.map(field => {
										const def = config.constructor.fieldDefinitions[field.name];
										const id = `se-setting-${field.name}`;
										return <div className="se-setting-row" key={field.name}>
											<div className="se-setting-copy">
												<div className="se-setting-title">
													<label htmlFor={id}>{field.label || def.title || field.name}</label>
													<Tooltip trigger={["hover", "focus"]} title={<>{field.help}<br />{field.applies}</>}>
														<InfoCircleOutlined className="se-setting-hint" tabIndex={0} aria-label="About this setting" />
													</Tooltip>
												</div>
												{/* What the mark shows, kept in the page for a screen reader: the field is described by both. */}
												<p className="se-visually-hidden" id={`${id}-help`}>{field.help}</p>
												<span className="se-visually-hidden" id={`${id}-applies`}>{field.applies}</span>
												{field.name === "surface_export.platform_source_of_truth" && <>
													<details className="se-setting-modes">
														<summary><RightOutlined aria-hidden="true" />What each mode does</summary>
													<p><strong>Save game:</strong> Accept a restored platform with a warning only when the server recorded as holding its current copy confirms the copy is gone. Example: reload yesterday’s save on both servers to recover a destroyed platform. A copy that another server still holds, or that cannot be checked, stays quarantined.</p>
													<p><strong>Plugin history:</strong> Protect restored copies that already transferred away. Example: roll back one instance while keeping the platform that arrived elsewhere.</p>
													</details>
													{instances.map(instance => <p className="se-setting-status" key={instance.instanceId}>{instance.instanceName}: {appliedMode(instance, saved[field.name])}</p>)}
												</>}
											</div>
											{field.kind === "boolean" ? <Form.Item name={field.name} valuePropName="checked">
												<Switch id={id} aria-describedby={`${id}-help ${id}-applies`}
													disabled={busy || !canWrite || !config.canAccess(field.name, ConfigAccess.write)} />
											</Form.Item> : field.name === "surface_export.platform_source_of_truth" ? <Form.Item name={field.name} rules={[{ required: true }]}>
												<Select id={id} aria-describedby={`${id}-help ${id}-applies`} size="large" options={[
													{ value: "save_game", label: "Save game" }, { value: "plugin_history", label: "Plugin history" },
												]} disabled={busy || !canWrite || !config.canAccess(field.name, ConfigAccess.write)} />
											</Form.Item> : <Form.Item name={field.name} rules={[{ required: true, message: "Enter a value." },
												{ type: "integer" as const, min: field.min, max: field.max,
													message: field.max ? `Enter a whole number from ${field.min} to ${field.max}.` : `Enter a whole number of ${field.min} or more.` }]}>
												<InputNumber id={id} aria-describedby={`${id}-help ${id}-applies`} addonAfter={field.unit} size="large"
													min={field.min} max={field.max} precision={0} disabled={busy || !canWrite || !config.canAccess(field.name, ConfigAccess.write)} />
											</Form.Item>}
										</div>;
									})}
								</section>;
							})}
						</div>
						<div className={`se-settings-actions${dirty ? " se-settings-actions-dirty" : ""}`}>
							<span role="status" className="se-settings-save-status">
								{dirty ? <span className="se-settings-unsaved-dot" aria-hidden="true" /> : <CheckCircleOutlined aria-hidden="true" />}
								{dirty ? "Unsaved changes" : notice || (canWrite ? "All changes saved" : "Read only")}
							</span>
							{canWrite && <div className="se-settings-buttons">
								<Button disabled={!dirty || busy} onClick={() => { form.setFieldsValue(saved); setDirty(false); setError(null); setNotice(""); }}>Discard changes</Button>
								<Button htmlType="submit" type="primary" loading={busy} disabled={!dirty || !canWrite}>Save changes</Button>
							</div>}
						</div>
					</Form>}
				</>}
			</section>
			<InstanceSettings active={active} instances={instances} />
		</div>
	</section>;
}
