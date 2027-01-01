import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Modal, Select, message as antMessage } from "antd";
import { ArrowRightOutlined, LoadingOutlined, SafetyCertificateOutlined } from "@ant-design/icons";

import { usePlanetOptions } from "./icons.js";
import { destinationOptions, canSelectDestination } from "../../shared/destination-options.js";
import { getErrorMessage, getProp } from "./utils.js";
import { CONTROLLER_PROBLEM, requestFailure } from "./request-failure.js";
import type { PlatformActionSource } from "./platform-actions.js";
import type { GatewayLinkPair } from "../../shared/gateway-links.js";
import type { JsonObject, SurfaceExportPlugin, SurfaceExportState } from "./view-models.js";
import gatewayArt from "../gateway/assets/gateway-hub-128.png";
import "./transfer-modal.css";

type TransferModalProps = {
	source: PlatformActionSource | null;
	presetTargetInstanceId?: number | null;
	onClose: () => void;
	plugin: SurfaceExportPlugin;
	state: SurfaceExportState;
	links?: readonly GatewayLinkPair[];
};

export default function TransferModal({ source, presetTargetInstanceId = null, onClose, plugin, state, links }: TransferModalProps) {
	const [targetInstanceId, setTargetInstanceId] = useState<number | null>(null);
	const [targetPlanet, setTargetPlanet] = useState<string | null>(null);
	const [problem, setProblem] = useState<{ type: "error" | "warning"; message: string; description: ReactNode } | null>(null);
	const [pendingSources, setPendingSources] = useState<Set<string>>(new Set());
	const pending = useRef(new Set<string>());
	const sourceKey = source ? `${source.instanceId}:${source.platformIndex}` : "";
	const submitting = pendingSources.has(sourceKey);
	const targetModPackId = useMemo(() => {
		if (targetInstanceId == null || !state.tree) return null;
		const instances = [
			...state.tree.hosts.flatMap(host => host.instances),
			...state.tree.unassignedInstances,
		];
		return instances.find(instance => instance.instanceId === targetInstanceId)?.modPackId ?? null;
	}, [state.tree, targetInstanceId]);
	const planetOptions = usePlanetOptions(targetInstanceId, targetModPackId);
	const fieldId = useId();
	/** The dialog can be closed, show another platform, or disappear with the whole page before the answer comes. */
	const shownSource = useRef("");
	useEffect(() => { shownSource.current = sourceKey; return () => { shownSource.current = ""; }; }, [sourceKey]);

	useEffect(() => {
		setTargetInstanceId(presetTargetInstanceId);
		setTargetPlanet(null);
		setProblem(null);
	}, [source?.instanceId, source?.platformIndex, presetTargetInstanceId]);

	const instanceOptions = useMemo(() => source ? destinationOptions(state.tree, source.instanceId, links) : [],
		[state.tree, source?.instanceId, links]);
	const targetAvailable = canSelectDestination(instanceOptions, targetInstanceId);

	async function handleSubmit() {
		if (!source || !targetAvailable || pending.current.has(sourceKey)) {
			return;
		}
		const serverName = instanceOptions.find(option => option.value === targetInstanceId)?.label;
		const tell = (type: "error" | "warning", message: string, description: ReactNode) => {
			if (shownSource.current === sourceKey) setProblem({ type, message, description });
			else antMessage[type](<>{source.platformName}: {message}. {description}</>, 15);
		};
		if (!source.platformUid) {
			tell("error", "The transfer did not start", "The page could not identify this platform. Reload the page, then try again.");
			return;
		}
		pending.current.add(sourceKey);
		setPendingSources(new Set(pending.current));
		setProblem(null);
		try {
			const response = await plugin.startTransfer({
				platformName: source.platformName,
				sourceInstanceId: source.instanceId,
				sourcePlatformIndex: source.platformIndex,
				sourcePlatformUid: source.platformUid,
				targetInstanceId: Number(targetInstanceId),
				forceName: source.forceName || "player",
				targetPlanet,
			}) as JsonObject;
			if (!getProp(response, "success", false)) tell("error", "The transfer did not start", String(getProp(response, "error", "The controller gave no reason.")));
			else if (shownSource.current === sourceKey) onClose();
		} catch (err: unknown) {
			console.error("The start of a transfer has no result", err);
			const failure = requestFailure(err);
			if (failure === "refused") tell("error", "The transfer did not start", getErrorMessage(err));
			else tell("warning", `It is unknown whether the transfer to ${serverName} started`,
				<>{failure === "controller" ? CONTROLLER_PROBLEM : "The answer of the controller was lost."} Look on the map whether the platform is on its way or has arrived before you try again. {
					state.canViewLogs && <a href={`/surface-export?tab=logs&platform=${encodeURIComponent(source.platformName)}`}>Look in the transaction logs</a>}</>);
		} finally {
			pending.current.delete(sourceKey);
			setPendingSources(new Set(pending.current));
		}
	}

	return (
		<Modal
			className="se-transfer-modal"
			width={620}
			centered
			open={Boolean(source)}
			title="Transfer platform"
			onCancel={onClose}
			onOk={handleSubmit}
			okText={submitting ? "Starting transfer…" : "Start Transfer"}
			okButtonProps={{ loading: submitting, disabled: submitting || !targetAvailable, icon: submitting ? undefined : <ArrowRightOutlined /> }}
			footer={(_, { OkBtn, CancelBtn }) => <div className="se-transfer-footer">
				<p className="se-transfer-assurance"><SafetyCertificateOutlined aria-hidden="true" />
					<span>Arrival is verified before the source is removed.</span></p>
				<div className="se-transfer-actions"><CancelBtn /><OkBtn /></div>
			</div>}
		>
			<div className="se-transfer-body" aria-busy={submitting}>
				{source && <section className="se-transfer-source" aria-label="Source platform">
					<img className="se-transfer-art" src={gatewayArt} alt="" />
					<div className="se-transfer-identity">
						<h3>{source.platformName}</h3>
						<span className="se-transfer-platform-id">Platform #{source.platformIndex}</span>
						<p><span className="se-transfer-origin-label">From</span> {source.instanceName}</p>
					</div>
				</section>}
				<div className="se-transfer-fields">
					<div className="se-transfer-field">
						<label htmlFor={`${fieldId}-instance`}>Destination instance</label>
						<Select
							id={`${fieldId}-instance`}
							aria-label="Target instance"
							disabled={submitting}
							placeholder="Choose an instance"
							options={instanceOptions}
							value={targetInstanceId}
							onChange={value => { setTargetInstanceId(value); setProblem(null); }}
						/>
					</div>
					<div className="se-transfer-field">
						<label htmlFor={`${fieldId}-planet`}>Arrival location <span>Optional</span></label>
						<Select
							id={`${fieldId}-planet`}
							aria-label="Destination location"
							disabled={submitting}
							placeholder="Use default location"
							options={planetOptions}
							value={targetPlanet}
							onChange={value => { setTargetPlanet(value ?? null); setProblem(null); }}
							allowClear
						/>
					</div>
				</div>
				{submitting && <div className="se-transfer-feedback" role="status" aria-live="polite"><Alert type="info" showIcon
					icon={<LoadingOutlined spin />} message="Starting transfer"
					description="The servers check whether the platform can be sent. You can close this window and follow the platform on the map." /></div>}
				{problem && <div className="se-transfer-feedback" role="alert"><Alert type={problem.type} showIcon data-testid="transfer-problem"
					message={problem.message} description={problem.description} /></div>}
			</div>
		</Modal>
	);
}
