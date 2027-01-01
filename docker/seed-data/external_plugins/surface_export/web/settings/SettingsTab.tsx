import { useContext, useEffect, useRef, useState } from "react";
import { Alert, Button, Modal, Spin } from "antd";
import { ClockCircleOutlined, ClusterOutlined, CloudServerOutlined, ReloadOutlined } from "@ant-design/icons";
import { ControlContext, useAccount } from "@clusterio/web_ui";
import { ConfigAccess, ControllerConfig, ControllerConfigGetRequest, ControllerConfigSetRequest,
	InstanceConfig, InstanceConfigGetRequest, InstanceConfigSetRequest } from "@clusterio/lib";
import { GetRunningSettingsRequest } from "../../messages.js";
import { getErrorMessage } from "../shared/utils.js";
import { SettingRow, serverName } from "./InstanceSettings.js";
import { different, display, edit, fieldsFor, initial, invalid, saveTarget,
	type Draft, type Snapshot, type Target, type Values } from "./settings-model.js";
import type { SurfaceExportState } from "../shared/view-models.js";
import "./style.css";

export { appliedMode } from "./InstanceSettings.js";

type Drafts = Record<string, Draft>;
const keyOf = (id: string): Target => id === "cluster" ? id : Number(id);
const count = (draft?: Draft) => Object.keys(draft?.edits || {}).length;

export default function SettingsTab({ active, state, profiling = 0, onPerformance }: {
	active: boolean; state: SurfaceExportState; profiling?: number; onPerformance?: () => void;
}) {
	const control = useContext(ControlContext);
	const account = useAccount();
	const [target, select] = useState<Target>("cluster");
	const [drafts, setDrafts] = useState<Drafts>({});
	const [reports, setReports] = useState<{ stamp: string; values: Record<number, Values>; errors?: Record<number, string> }>({ stamp: "", values: {} });
	const [review, setReview] = useState(false);
	const [saving, setSaving] = useState(false);
	const [revision, refresh] = useState(0);
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(false);
	const [results, setResults] = useState<Record<string, string>>({});
	const handled = useRef(0);
	const focused = useRef(0);
	const reading = useRef(false);
	const panel = useRef<HTMLElement>(null);
	const outcomePanel = useRef<HTMLDivElement>(null);
	useEffect(() => { outcomePanel.current?.scrollIntoView?.({ block: "nearest" }); }, [results]);
	const live = state.liveStatus === "live";
	const servers = [...(state.tree?.hosts.flatMap(host => host.instances) || []), ...(state.tree?.unassignedInstances || [])];
	const ids: Target[] = ["cluster", ...servers.map(s => s.instanceId)];
	const server = servers.find(s => s.instanceId === target);
	const label = (id: Target) => {
		const item = servers.find(s => s.instanceId === id);
		return id === "cluster" ? "Cluster" : item ? serverName(item, servers) : "Missing server #" + id;
	};
	const allowed = (id: Target, action: "get" | "update") => account.hasPermission(
		id === "cluster" ? (action === "get" ? "core.controller.get_config" : "core.controller.update_config")
			: (action === "get" ? "core.instance.get_config" : "core.instance.update_config")) === true;
	const readable = allowed(target, "get");
	const writable = allowed(target, "update");
	const present = target === "cluster" || Boolean(server);
	const draft = drafts[target];
	const dirty = count(draft) > 0;
	const edited = Object.keys(drafts).map(keyOf).filter(id => count(drafts[id]))
		.sort((a, b) => ids.indexOf(a) - ids.indexOf(b));
	const total = edited.reduce<number>((n, id) => n + count(drafts[id]), 0);
	const fields = fieldsFor(target);
	const needsCheck = edited.some(id => drafts[id].unconfirmed);
	const blocked = !live || saving || edited.some(id => !ids.includes(id) || !allowed(id, "get") || !allowed(id, "update")
		|| fieldsFor(id).some(f => Object.hasOwn(drafts[id].edits, f.name) && invalid(f, drafts[id].edits[f.name])));

	async function read(id: Target): Promise<Snapshot> {
		const cluster = id === "cluster";
		const raw = cluster ? await control.send(new ControllerConfigGetRequest()) : await control.send(new InstanceConfigGetRequest(id));
		const config = cluster ? ControllerConfig.fromJSON(raw, "control") : InstanceConfig.fromJSON(raw, "control");
		const saved: Values = {};
		const writableKeys: string[] = [];
		for (const field of fieldsFor(id)) {
			const name = field.name;
			if (!config.canAccess(name, ConfigAccess.read)) continue;
			const value = raw[name];
			if (typeof value !== "number" && typeof value !== "boolean" && typeof value !== "string") continue;
			saved[name] = value;
			if (field.kind !== "planets" && config.canAccess(name, ConfigAccess.write)) writableKeys.push(name);
		}
		if (!Object.keys(saved).length) throw new Error("No readable settings returned");
		return { saved, writable: writableKeys };
	}

	useEffect(() => {
		if (!active || !profiling || handled.current === profiling || !servers.length) return;
		handled.current = profiling;
		select(server?.instanceId ?? servers[0].instanceId);
	}, [active, profiling, servers.length]);
	useEffect(() => {
		let cancelled = false;
		setError("");
		reading.current = active && live && readable && present && !dirty && !saving;
		setLoading(reading.current);
		if (!reading.current) return;
		read(target).then(snapshot => {
			if (!cancelled) setDrafts(old => ({ ...old, [target]: initial(snapshot) }));
		}).catch((err: unknown) => {
			if (!cancelled) setError(getErrorMessage(err, "Could not load settings."));
		}).finally(() => {
			if (cancelled) return;
			reading.current = false;
			setLoading(false);
		});
		return () => { cancelled = true; };
		// Not when an edit returns to the saved value: reading replaces the field that somebody types in, as in 100 on the way to 1000.
	}, [control, target, readable, present, active, live, revision, saving]);

	// Once for each press of Profiling settings, and after the read that replaces the switch.
	useEffect(() => {
		if (!active || focused.current === profiling || reading.current || !server || !draft) return;
		focused.current = profiling;
		panel.current?.querySelector?.<HTMLElement>(".se-profile-switch")?.focus();
	}, [active, profiling, target, loading]);

	// Never reuse a previous startup's report or send it to the wrong server.
	const scope = target === "cluster" ? "passengers" : "instance";
	const visible = server ? [server] : target === "cluster" ? servers : [];
	const stamp = JSON.stringify([scope, target, live, active, revision, readable,
		visible.map(s => [s.instanceId, s.connected, s.status, s.startedAtMs, s.recovery?.epoch, s.recovery?.state])]);
	useEffect(() => {
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		setReports({ stamp, values: {} });
		if (!active || !live || !readable) return;
		async function poll() {
			const values: Record<number, Values> = {};
			const errors: Record<number, string> = {};
			await Promise.all(visible.map(async s => {
				if (!s.connected || s.status !== "running" || s.recovery?.state !== "ready") return;
				let deadline: ReturnType<typeof setTimeout> | undefined;
				try {
					const result = await Promise.race([
						control.send(new GetRunningSettingsRequest(s.instanceId, scope)),
						new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error("Read timed out")), 8000); }),
					]);
					if (result.instanceId === s.instanceId && result.epoch === s.recovery.epoch) values[s.instanceId] = result.values;
				} catch (error) {
					errors[s.instanceId] = serverName(s, servers) + " · " + getErrorMessage(error);
				} finally {
					clearTimeout(deadline);
				}
			}));
			if (!cancelled) {
				setReports({ stamp, values, errors });
				timer = setTimeout(poll, 15000);
			}
		}
		void poll();
		return () => { cancelled = true; clearTimeout(timer); };
	}, [stamp, control]);
	const running = reports.stamp === stamp ? reports.values : {};

	async function save() {
		if (blocked) return;
		setSaving(true);
		const next = { ...drafts };
		const outcomes: Record<string, string> = {};
		try {
			for (const id of edited) {
				if (needsCheck && !next[id].unconfirmed) continue;
				next[id] = await saveTarget(next[id], () => read(id), async values => {
					const changes = Object.fromEntries(Object.entries(values).map(([n, v]) => [n, String(v)]));
					if (id === "cluster") await control.send(new ControllerConfigSetRequest(changes));
					else await control.send(new InstanceConfigSetRequest(id, changes));
				});
				outcomes[id] = next[id].problem || next[id].notice || "Unknown";
			}
			setDrafts(next);
			setResults(outcomes);
			setReview(false);
			refresh(n => n + 1);
		} finally { setSaving(false); }
	}

	function discard() {
		setDrafts(old => { const copy = { ...old }; delete copy[target]; return copy; });
		setResults({});
		refresh(n => n + 1);
	}

	const busy = saving || loading || !live;
	const choices = [...ids, ...edited.filter(id => !ids.includes(id))];
	return <section className="se-settings" aria-label="Surface Export settings">
		<header className="se-settings-head">
			<div><h2>Settings</h2><p>Choose where changes apply and check what’s running.</p></div>
			<div><Button icon={<ReloadOutlined />} disabled={busy} onClick={() => refresh(n => n + 1)}>Refresh</Button>
				{onPerformance && <Button icon={<ClockCircleOutlined />} onClick={onPerformance}>View measured timings</Button>}</div>
		</header>
		{!live && <Alert type="warning" message="Connection unavailable. Running values are unknown. Reconnect to save." />}
		{Object.keys(results).length > 0 && <div className="se-outcomes" ref={outcomePanel} role="status">
			{Object.entries(results).map(([key, message]) => <div key={key}><b>{label(keyOf(key))}</b> · {message}</div>)}
		</div>}
		<div className="se-settings-layout">
			<nav aria-label="Applies to"><h3>Applies to</h3>
				{choices.map(id => {
					const item = servers.find(s => s.instanceId === id);
					const edits = count(drafts[id]);
					const pending = id === target && draft && fields.some(f => different(f, draft.saved[f.name], running[Number(id)]?.[f.name]));
					return <button key={id} type="button" aria-current={target === id} disabled={saving} onClick={() => select(id)}>
						{id === "cluster" ? <ClusterOutlined /> : <CloudServerOutlined />}
						<span><b>{label(id)}</b><small>{id === "cluster" ? "All servers" : !item ? "Unavailable" :
							!live || !item.connected ? "Disconnected" : item.status === "running" ? "Running" : item.status}</small>
							{edits ? <strong>{drafts[id].unconfirmed ? "Save unconfirmed" : edits + " unsaved"}</strong> : pending ? <strong>Restart required</strong> : null}</span>
					</button>;
				})}
			</nav>
			<article ref={panel}>
				<header><small>{target === "cluster" ? "Cluster settings" : "Server · #" + target}</small>
					<h3>{target === "cluster" ? "All servers" : label(target)}</h3>
					<p>{target === "cluster" ? "Each rule takes effect at the time shown below." : "Saved changes apply when this server next starts."}</p></header>
				{reports.stamp === stamp && reports.errors && Object.keys(reports.errors).length > 0 && <Alert type="warning" message="Running values unavailable" description={Object.values(reports.errors).join(" · ")} />}
				{!present ? <Alert message="This server is no longer available. Discard its draft to continue." type="warning" />
					: !readable ? <Alert message="You don’t have permission to read this configuration." type="info" />
					: error ? <Alert message={error} type="error" />
					: loading || !draft ? (live && <Spin aria-label="Loading settings" />)
					: <>
						{!writable && <Alert message="Read only. You need configuration update permission to save." type="info" />}
						{[...new Set(fields.map(f => f.group))].map(group => <section key={group}>
							<h4>{group}</h4>
							{fields.filter(f => f.group === group).map(f => Object.hasOwn(draft.saved, f.name) ?
								<SettingRow key={f.name} field={f} server={server} servers={live ? servers : []} reports={running} draft={draft}
									disabled={!writable || busy || !!draft.unconfirmed} onEdit={v => {
										setResults({});
										setDrafts(old => ({ ...old, [target]: edit(old[target], f.name, v) }));
									}} /> : <p className="se-unavailable" key={f.name}>{f.label} · Saved value unavailable</p>)}
						</section>)}
					</>}
			</article>
		</div>
		<footer className={total ? "has-changes" : undefined}><span aria-live="polite">{needsCheck ? "Save unconfirmed · Recheck values" : total ? total + " unsaved · " + edited.length + (edited.length === 1 ? " target" : " targets") : "No unsaved changes"}</span>
			{dirty && <Button disabled={saving} onClick={discard}>Discard · {label(target)}</Button>}
			<Button disabled={!total || saving} type="primary" onClick={() => setReview(true)}>Review changes</Button>
		</footer>
		<Modal title="Review changes" open={review} width={650} onCancel={() => !saving && setReview(false)} onOk={save}
			okText={needsCheck ? "Recheck saved values" : "Save changes"} okButtonProps={{ disabled: blocked }} confirmLoading={saving}>
			<div className="se-review">
				{edited.map(id => <section key={id}><h3>{label(id)}{id === "cluster" ? " · All servers" : " · #" + id}</h3>
					{!allowed(id, "get") ? <p>Access removed</p> : fieldsFor(id).filter(f => Object.hasOwn(drafts[id].edits, f.name)).map(f =>
						<div key={f.name}><span>{f.label}<small>{f.applies}</small></span>
							<b>{display(drafts[id].saved[f.name])} → {display(drafts[id].edits[f.name])}</b></div>)}
					{drafts[id].problem && <p>{drafts[id].problem}</p>}
				</section>)}
				{blocked && !saving && <p>Resolve any invalid values, missing servers or permission changes before saving.</p>}
				<p>Each target saves separately. Saving will not restart a server.</p>
			</div>
		</Modal>
	</section>;
}
