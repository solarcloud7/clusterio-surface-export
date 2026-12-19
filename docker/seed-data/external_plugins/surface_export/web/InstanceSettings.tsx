import { useContext, useEffect, useState } from "react";
import { Alert, Button, Form, InputNumber, Select, Spin, Switch, Tooltip, Typography } from "antd";
import { BugOutlined, CheckCircleOutlined, ClockCircleOutlined, ControlOutlined, InfoCircleOutlined } from "@ant-design/icons";
import { ControlContext, useAccount } from "@clusterio/web_ui";
import { Config, ConfigAccess, InstanceConfig, InstanceConfigGetRequest, InstanceConfigSetRequest } from "@clusterio/lib";
import { getErrorMessage } from "./utils.js";
import { INSTANCE_SETTINGS, PLANETS_FIELD, instanceSettingProblem } from "../shared/instance-settings.js";
import { IconPackScope, PlanetIcon } from "./icons.js";

const groups = [
	{ id: "work", title: "Batches", icon: <ControlOutlined /> },
	{ id: "diagnostics", title: "Diagnostics", icon: <BugOutlined /> },
] as const;

type Values = Record<string, ReturnType<InstanceConfig["get"]>>;
type InstanceChoice = { instanceId: number; instanceName: string; modPackId?: number | null };

/** One instance's Surface Export settings: pick the instance, edit, save. They apply when the instance next starts. */
export default function InstanceSettings({ active, instances }: { active: boolean; instances: InstanceChoice[] }) {
	const control = useContext(ControlContext);
	const account = useAccount();
	const canRead = account.hasPermission("core.instance.get_config") === true;
	const canWrite = account.hasPermission("core.instance.update_config") === true;
	const [form] = Form.useForm<Values>();
	const [chosen, setChosen] = useState<number | null>(null);
	const [config, setConfig] = useState<Config<Values> | null>(null);
	// The instance the values on screen belong to. They stay up while another instance loads, and may not be edited or saved meanwhile.
	const [loadedFor, setLoadedFor] = useState<number | null>(null);
	const [saved, setSaved] = useState<Values>({});
	const [dirty, setDirty] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState("");
	const selected = instances.find(instance => instance.instanceId === chosen);
	const instanceId = dirty ? loadedFor : selected?.instanceId ?? instances[0]?.instanceId ?? null;
	const missing = dirty && !selected;
	const editable = canWrite && !busy && !missing && loadedFor === instanceId;
	const debugOn = Form.useWatch("surface_export.debug_mode", form) === true;

	function acceptConfig(id: number, next: Config<Values>) {
		const values: Values = {};
		for (const setting of INSTANCE_SETTINGS) {
			if (next.canAccess(setting.name, ConfigAccess.read)) values[setting.name] = next.get(setting.name);
		}
		setConfig(next);
		setChosen(id);
		setLoadedFor(id);
		setSaved(values);
		form.setFieldsValue(values);
		setDirty(false);
	}

	async function read(id: number) {
		return InstanceConfig.fromJSON(await control.send(new InstanceConfigGetRequest(id)), "control") as unknown as Config<Values>;
	}

	useEffect(() => {
		// Only refresh clean forms on activation or a change of instance.
		if (!active || !canRead || dirty || instanceId === null) return;
		let cancelled = false;
		setBusy(true);
		setError(null);
		setNotice("");
		// The form stays as it is until the next instance's values arrive, so nothing on the page moves.
		read(instanceId).then(next => { if (!cancelled) acceptConfig(instanceId, next); }).catch((err: unknown) => {
			if (!cancelled) setError(getErrorMessage(err, "Could not load this instance's settings."));
		}).finally(() => { if (!cancelled) setBusy(false); });
		return () => { cancelled = true; };
	}, [control, active, canRead, instanceId]);

	async function save(values: Values) {
		if (!editable || !config || instanceId === null) return;
		const changes: Record<string, string> = {};
		for (const setting of INSTANCE_SETTINGS) {
			if (!config.canAccess(setting.name, ConfigAccess.write) || values[setting.name] === saved[setting.name]) continue;
			if (instanceSettingProblem(setting, values[setting.name])) return;
			changes[setting.name] = String(values[setting.name]);
		}
		if (!Object.keys(changes).length) return;
		setBusy(true);
		setError(null);
		setNotice("");
		try {
			await control.send(new InstanceConfigSetRequest(instanceId, changes));
			acceptConfig(instanceId, await read(instanceId));
			setNotice("Saved. Restart the instance to apply.");
		} catch (err: unknown) {
			return setError(getErrorMessage(err, "Could not save or verify this instance's settings. Reload to check the stored values."));
		} finally { setBusy(false); }
	}

	const planets = config?.canAccess(PLANETS_FIELD, ConfigAccess.read)
		? String(config.get(PLANETS_FIELD) ?? "").split(",").map(name => name.trim()).filter(Boolean) : null;
	const modPackId = instances.find(instance => instance.instanceId === instanceId)?.modPackId;
	const definitions = config?.constructor.fieldDefinitions;

	return <section className="se-settings-instances" aria-labelledby="se-settings-instances-title">
		<header className="se-settings-instances-header">
			<Typography.Title level={4} id="se-settings-instances-title">Instance settings</Typography.Title>
			{canRead && instances.length > 0 && <Select aria-label="Instance" className="se-settings-instance-picker" value={instanceId}
				disabled={dirty || busy} onChange={setChosen} title={dirty ? "Save or discard the changes first." : undefined}
				options={instances.map(instance => ({ value: instance.instanceId, label: instance.instanceName }))} />}
		</header>
		{!canRead ? <Alert type="info" message="Instance settings require permission to view instance configuration." />
			: !instances.length && !dirty ? <Alert type="info" message="No instances yet." /> : <>
				{missing && <Alert type="warning" message={`Instance ${loadedFor} is unavailable. Wait for it to return or discard your changes.`} />}
				{error && <Alert type="error" showIcon message={error} />}
				{!canWrite && <Alert type="info" message="Read only. Saving requires permission to update instance configuration." />}
				{busy && !config && <Spin aria-label="Loading instance settings" />}
				{config && definitions && <Form form={form} layout="vertical" requiredMark={false} onFinish={save} disabled={!editable}
					onValuesChange={(_, values: Values) => { setDirty(INSTANCE_SETTINGS.some(setting => values[setting.name] !== saved[setting.name])); setNotice(""); }}>
					<div className="se-settings-editor">
						{groups.map(group => {
							const settings = INSTANCE_SETTINGS.filter(setting => setting.group === group.id && config.canAccess(setting.name, ConfigAccess.read));
							if (!settings.length) return null;
							return <section className="se-settings-group" key={group.id} aria-labelledby={`se-instance-settings-${group.id}`}>
								<header className="se-settings-group-header">
									<span className="se-settings-group-icon" aria-hidden="true">{group.icon}</span>
									<Typography.Title level={4} id={`se-instance-settings-${group.id}`}>{group.title}</Typography.Title>
								</header>
								{settings.map(setting => {
									const def = definitions[setting.name];
									const id = `se-instance-setting-${setting.name}`;
									const hint = def?.description || "";
									const locked = !editable || !config.canAccess(setting.name, ConfigAccess.write);
									return <div className="se-setting-row" key={setting.name}>
										<div className="se-setting-copy">
											<div className="se-setting-title">
												<label htmlFor={id}>{def?.title || setting.name}</label>
												{hint && <Tooltip trigger={["hover", "focus"]} title={hint}>
													<InfoCircleOutlined className="se-setting-hint" tabIndex={0} aria-label="About this setting" />
												</Tooltip>}
											</div>
											<p className="se-visually-hidden" id={`${id}-help`}>{hint}</p>
										</div>
										{setting.kind === "boolean" ? <Form.Item name={setting.name} valuePropName="checked">
											<Switch id={id} aria-describedby={`${id}-help`} disabled={locked || (setting.needs !== undefined && !debugOn)} />
										</Form.Item> : <Form.Item name={setting.name} rules={[{
											validator: (_, value) => {
												const problem = instanceSettingProblem(setting, value);
												return problem ? Promise.reject(new Error(problem)) : Promise.resolve();
											},
										}]}>
											<InputNumber id={id} aria-describedby={`${id}-help`} addonAfter={setting.unit} size="large"
												min={setting.min} max={setting.max} precision={0} disabled={locked} />
										</Form.Item>}
									</div>;
								})}
								{group.id === "work" && planets !== null && <div className="se-setting-row">
									<div className="se-setting-copy">
										<div className="se-setting-title">
											<span className="se-setting-name">{definitions[PLANETS_FIELD]?.title || "Planets on this server"}</span>
											<Tooltip trigger={["hover", "focus"]} title="Set on the instance's own configuration page. Names must match installed planets; invalid configuration prevents startup recovery from releasing platforms.">
												<InfoCircleOutlined className="se-setting-hint" tabIndex={0} aria-label="About this setting" />
											</Tooltip>
										</div>
									</div>
									<span className="se-setting-readonly">{!planets.length ? "Every planet" : <IconPackScope modPackId={modPackId}>
										{planets.map((name, index) => {
											const label = index === 0 ? `${name} (default planet): arrivals land here` : name;
											return <span key={name} role="img" aria-label={label} title={label}><PlanetIcon name={name} size={24} title="" /></span>;
										})}
									</IconPackScope>}</span>
								</div>}
							</section>;
						})}
					</div>
					<div className={`se-settings-actions${dirty ? " se-settings-actions-dirty" : ""}`}>
						<span role="status" className="se-settings-save-status">
							{dirty ? <span className="se-settings-unsaved-dot" aria-hidden="true" /> : notice ? <CheckCircleOutlined aria-hidden="true" /> : <ClockCircleOutlined aria-hidden="true" />}
							{dirty ? "Unsaved changes" : notice || "Changes apply when the instance restarts."}
						</span>
						{canWrite && <div className="se-settings-buttons">
							<Button disabled={!dirty || busy} onClick={() => { form.setFieldsValue(saved); setDirty(false); setError(null); setNotice(""); }}>Discard changes</Button>
							<Button htmlType="submit" type="primary" loading={busy} disabled={!dirty || !editable}>Save changes</Button>
						</div>}
					</div>
				</Form>}
			</>}
	</section>;
}
