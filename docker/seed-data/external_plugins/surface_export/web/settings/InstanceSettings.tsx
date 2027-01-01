import { InputNumber, Select, Switch } from "antd";
import { IconPackScope, PlanetIcon } from "../shared/icons.js";
import { configuredPlanets } from "../../shared/planets.js";
import type { InstanceNodeModel } from "../shared/view-models.js";
import { different, display, invalid, limit, policy, profile, type Draft, type Field, type Value, type Values } from "./settings-model.js";

/** Recovery readiness and the applied policy are independent facts. */
export function appliedMode({ status, connected, recovery }: Pick<InstanceNodeModel, "status" | "connected" | "recovery">, configured: unknown): string {
	if (status !== "running" || !connected) return "applied mode unverified";
	const waiting = recovery?.waitingForController ? " · waiting for the controller" : "";
	if (!recovery?.mode) return `applied mode unverified${waiting}`;
	return `${display(recovery.mode)} applied${recovery.mode !== configured ? " · restart required" : ""}${
		waiting || (recovery.state !== "ready" ? " · recovery not ready" : "")}`;
}

export function serverName(server: InstanceNodeModel, servers: InstanceNodeModel[]) {
	return servers.some(s => s.instanceId !== server.instanceId && s.instanceName === server.instanceName)
		? server.instanceName + " #" + server.instanceId : server.instanceName;
}

export function SettingRow({ field, draft, server, servers, reports, disabled, onEdit }: {
	field: Field; draft: Draft; server?: InstanceNodeModel; servers: InstanceNodeModel[]; reports: Record<number, Values>;
	disabled: boolean; onEdit: (value: Value) => void;
}) {
	const { name, kind, label } = field;
	const saved = draft.saved[name], changed = Object.hasOwn(draft.edits, name);
	const value = changed ? draft.edits[name] : saved;
	const live = server && reports[server.instanceId];
	const running = live?.[name];
	const pending = different(field, saved, running);
	const dependency = field.needs;
	const unavailable = dependency && (draft.edits[dependency] ?? draft.saved[dependency]) !== true;
	const locked = disabled || !draft.writable.includes(name) || Boolean(unavailable);
	const bad = changed && invalid(field, value);
	const id = "se-" + name.replace(".", "-");
	const props = { id, disabled: locked, "aria-label": label, "aria-describedby": id + "-help" };
	const options = name === limit ? [{ value: 1, label: "1 · Sequential" }, { value: 2, label: "2 · Overlapping" }]
		: [{ value: "plugin_history", label: "Plugin history" }, { value: "save_game", label: "Save game" }];
	const planetNames = configuredPlanets(saved);
	return <div className={"se-option" + (changed ? " is-edited" : "")} data-setting={name}>
		<div className="se-option-body">
			<label htmlFor={id}>{label}</label>
			<p id={id + "-help"}>{field.help} {!server && <span className="se-when">Applies {field.applies[0].toLowerCase() + field.applies.slice(1)}.</span>}</p>
			{kind === "planets" && server && planetNames.length > 0 && <IconPackScope modPackId={server.modPackId ?? undefined} instanceId={server.instanceId}>
				<div className="se-planets">{planetNames.map((p, i) => <span key={p}><PlanetIcon name={p} size={20} title="" />
					{p}{i === 0 && " (home)"}</span>)}</div>
			</IconPackScope>}
			<div className="se-evidence">
				<span>Saved <b>{display(saved)}</b></span>
				{server && <span>Running <b>{display(running)}</b></span>}
				{pending && <strong>Restart required</strong>}
				{changed && <strong>{draft.unconfirmed ? "Save unconfirmed" : "Unsaved"}</strong>}
				{unavailable && <span>Enable debug mode to edit</span>}
				{dependency && running === true && live?.[dependency] === false && <strong>Inactive while debug mode is off</strong>}
			</div>
			{!server && (name === policy || field.group === "Gateway passengers") && <div className="se-applied">
				{servers.map(s => <div key={s.instanceId}>{serverName(s, servers)} · {name === policy ? appliedMode(s, saved)
					: <>Running {display(reports[s.instanceId]?.[name])}{different(field, saved, reports[s.instanceId]?.[name]) && <strong> · Differs from saved</strong>}</>}</div>)}
			</div>}
			{bad && <span className="se-invalid" role="alert">Enter a whole number {field.max ? "from " + field.min + " to " + field.max : "of 1 or more"}.</span>}
		</div>
		<div className="se-option-control">
			{kind === "planets" ? <a href={"instances/" + server?.instanceId + "/view"} target="_blank" rel="noreferrer">Instance configuration ↗</a>
				: kind === "boolean" ? <Switch {...props} checked={value === true} onChange={onEdit} className={name === profile ? "se-profile-switch" : undefined} />
				: kind === "policy" || name === limit ? <Select<string | number> {...props} options={options} value={typeof value === "number" || typeof value === "string" ? value : undefined} onChange={onEdit} />
				: <><InputNumber {...props} value={typeof value === "number" ? value : null} onChange={onEdit} status={bad ? "error" : undefined} />
					<small>{field.unit}{field.max ? (field.unit ? " · " : "") + field.min + "–" + field.max.toLocaleString() : " · min " + field.min}</small></>}
		</div>
	</div>;
}
