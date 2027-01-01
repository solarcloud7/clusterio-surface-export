import { useMemo, useRef, useState, type ReactNode } from "react";
import {
	Alert,
	Button,
	Input,
	Modal,
	Select,
	Space,
	Upload,
	message as antMessage,
} from "antd";
import type { UploadChangeParam, UploadFile } from "antd/es/upload/interface";
import type { ImportBlueprintOptions, ImportUploadedExportOptions } from "../../messages.js";
import { UploadOutlined } from "@ant-design/icons";

import { usePlanetOptions } from "./icons.js";
import { destinationOptions, canSelectDestination } from "../../shared/destination-options.js";
import { importableSnapshot, newRestoreRequestId } from "../../shared/snapshot.js";
import { classifyImportText, platformLeftBehind, platformNameError, type BlueprintDescription } from "../../shared/blueprint-import.js";
import { CONTROLLER_PROBLEM, requestFailure } from "./request-failure.js";
import { readTextFile, getErrorMessage, getProp } from "./utils.js";
import type { JsonObject, SurfaceExportPlugin, SurfaceExportState } from "./view-models.js";

export type RestoreSnapshot = { exportId: string; timestamp: number | null; platformName: string };

type ImportModalProps = {
	open: boolean;
	onClose: () => void;
	plugin: SurfaceExportPlugin;
	state: SurfaceExportState;
	snapshot?: RestoreSnapshot;
};

export default function ImportModal({ open, onClose, plugin, state, snapshot }: ImportModalProps) {
	const submitting = useRef(false);
	const [restoreRequestId] = useState(newRestoreRequestId);
	/** A platform exists or may exist. Another try would create a second one, so this dialog does not start it. */
	const [unfinished, setUnfinished] = useState<{ message: string; description: ReactNode } | null>(null);
	const [fileList, setFileList] = useState<UploadFile[]>([]);
	const [payload, setPayload] = useState<JsonObject | null>(null);
	const [blueprint, setBlueprint] = useState<{ text: string; description: BlueprintDescription } | null>(null);
	const [parseError, setParseError] = useState<string | null>(null);
	const [forceName, setForceName] = useState("player");
	const [platformName, setPlatformName] = useState("");
	const [targetInstanceId, setTargetInstanceId] = useState<number | null>(null);
	const [targetPlanet, setTargetPlanet] = useState<string | null>(null);
	const [importing, setImporting] = useState(false);

	const instanceOptions = useMemo(() => destinationOptions(state.tree), [state.tree]);
	const targetAvailable = canSelectDestination(instanceOptions, targetInstanceId);

	const planetOptions = usePlanetOptions();


	function resetState() {
		setFileList([]);
		setPayload(null);
		setBlueprint(null);
		setParseError(null);
		setUnfinished(null);
		setForceName("player");
		setPlatformName("");
		setTargetInstanceId(null);
		setTargetPlanet(null);
	}

	function handleClose() {
		resetState();
		onClose();
	}

	async function handleFileChange({ fileList: next }: UploadChangeParam<UploadFile>) {
		const latest = next.slice(-1);
		setFileList(latest);
		setPayload(null);
		setBlueprint(null);
		setParseError(null);
		if (!latest.length) return;

		const file = latest[0]?.originFileObj;
		if (!file) {
			setParseError("Unable to access selected file");
			return;
		}
		try {
			const found = await classifyImportText(await readTextFile(file));
			if (found.kind === "blueprint") {
				setBlueprint({ text: found.text, description: found.blueprint });
				return;
			}
			const parsed = found.data as JsonObject;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error("JSON root must be an object");
			}
			importableSnapshot(parsed);
			setPayload(parsed);
		} catch (err: unknown) {
			console.error("Failed to parse selected import file", err);
			setParseError(getErrorMessage(err, "Invalid JSON file"));
		}
	}

	const serverName = instanceOptions.find(option => option.value === targetInstanceId)?.label ?? `server ${targetInstanceId}`;
	const lookFirst = `Look at the platforms of ${serverName} before you try again, because another try can create a second platform. Then close this dialog and open it again.`;

	function historyLink(text: string, operationId?: string | null) {
		if (!state.canViewLogs) return null;
		return <a href={`/surface-export?tab=logs${operationId ? `&transfer=${encodeURIComponent(operationId)}` : ""}`}>{text}</a>;
	}

	async function submitBlueprint(instanceId: number, found: { text: string; description: BlueprintDescription }) {
		const request: ImportBlueprintOptions = {
			targetInstanceId: instanceId,
			blueprintString: found.text,
			platformName: platformName.trim() || null,
			targetPlanet: targetPlanet || null,
		};
		// Clusterio refuses a name that is too long with an error that does not say whether the request was carried out.
		const nameError = request.platformName && platformNameError(request.platformName);
		if (nameError) {
			setParseError(`No platform was built: ${nameError}`);
			return;
		}
		const response = await plugin.importBlueprint(request) as JsonObject;
		if (!getProp(response, "success", false)) {
			const left = platformLeftBehind(response as Parameters<typeof platformLeftBehind>[0]);
			const name = `"${String(getProp(response, "platformName", ""))}"`, error = String(getProp(response, "error", "The server gave no reason."));
			if (left === null) setParseError(response.failedStep ? `No platform was built: ${error}` : error);
			else if (left === "unknown" && response.outcomeUnknown) setUnfinished({ message: `It is unknown whether ${name} was built on ${serverName}`, description: lookFirst });
			else if (left === "unknown") setUnfinished({ message: `${name} may exist on ${serverName}`, description: `The build failed: ${error}. ${lookFirst}` });
			else setUnfinished({ message: `${name} (platform ${left}) exists on ${serverName}, but it is not complete`,
				description: `The build failed: ${error}. The platform stays there. ${lookFirst}` });
			antMessage.error("The blueprint import did not finish", 10);
			return;
		}
		const report = getProp<JsonObject>(response, "report", {});
		const summary = `Platform "${String(getProp(response, "platformName", ""))}": ${String(getProp(report, "entitiesBuilt", "?"))} of ${String(getProp(report, "entitiesExpected", "?"))} entities built, ${String(getProp(report, "ghostsLeft", "?"))} ghosts left`;
		if (getProp(report, "complete", false)) antMessage.success(summary, 10);
		else antMessage.warning(`${summary}; the platform is missing parts of the blueprint`, 10);
		handleClose();
	}

	async function handleSubmit() {
		if (targetInstanceId === null || !targetAvailable || (!payload && !blueprint && !snapshot) || submitting.current || unfinished) return;
		submitting.current = true;
		setImporting(true);
		try {
			if (blueprint && !snapshot) {
				await submitBlueprint(targetInstanceId, blueprint);
				return;
			}
			const request: ImportUploadedExportOptions = {
				targetInstanceId,
				exportData: snapshot ? {} : payload!,
				restoreExportId: snapshot?.exportId || null,
				restoreRequestId: snapshot ? restoreRequestId : null,
				forceName: forceName || "player",
				platformName: platformName.trim() || null,
			};
			if (targetPlanet) {
				request.targetPlanet = targetPlanet;
			}
			const response = await plugin.importUploadedExport(request) as JsonObject;
			if (!getProp(response, "success", false)) {
				const error = String(getProp(response, "error", "Import failed"));
				const operationId = getProp(response, "operationId", null);
				if (snapshot && typeof operationId === "string") setUnfinished({ message: "Restore was not confirmed",
					description: <>{error}. Check this attempt’s transfer history before starting another restoration. {historyLink("View this restoration attempt", operationId)}</> });
				else setParseError(error);
				antMessage.error(error, 10);
				return;
			}
			const what = `${snapshot ? "restore" : "import"} of "${String(getProp(response, "platformName", null) ?? (platformName.trim() || snapshot?.platformName || payload?.platform_name || "the platform"))}"`;
			const follow = historyLink("Follow it in the transaction logs", getProp<string | null>(response, "operationId", null));
			if (response.outcomeUnknown) antMessage.warning(<>{serverName} has not confirmed the {what}. Look at the platforms of {serverName} before you try again. {follow}</>, 15);
			else antMessage.success(<>The {what} to {serverName} has started. {follow}</>, 15);
			handleClose();
		} catch (err: unknown) {
			console.error("The import has no result", err);
			const failure = requestFailure(err);
			if (failure === "refused") setParseError(`The import was refused: ${getErrorMessage(err)}`);
			else setUnfinished({ message: `It is unknown whether the ${snapshot ? "restore" : "import"} to ${serverName} started`,
				description: <>{failure === "controller" ? CONTROLLER_PROBLEM : "The answer of the controller was lost."} {lookFirst} {
					blueprint && !snapshot ? null : historyLink("Look in the transaction logs", snapshot ? `restore:${restoreRequestId}` : null)}</> });
		} finally {
			submitting.current = false;
			setImporting(false);
		}
	}

	return (
		<Modal
			open={open}
			title={snapshot ? "Restore from snapshot" : "Import JSON or blueprint"}
			onCancel={handleClose}
			onOk={handleSubmit}
			okText={snapshot ? "Restore platform" : blueprint ? "Build platform" : "Import"}
			closable={!importing}
			maskClosable={!importing}
			cancelButtonProps={{ disabled: importing }}
			okButtonProps={{ loading: importing, disabled: importing || !!unfinished || (!payload && !blueprint && !snapshot) || !targetAvailable }}
		>
			<Space direction="vertical" size="middle" className="se-full-width">
				{snapshot ? <Alert type="warning" showIcon message={snapshot.platformName}
					description={`${snapshot.timestamp == null ? "Snapshot date unavailable" : `Snapshot saved ${new Date(snapshot.timestamp).toLocaleString()}`}. This creates a new platform on the selected destination. Another copy may already exist, including on offline instances. The original transfer history stays unchanged.`} /> : <Upload
					accept=".json,.txt,application/json,text/plain"
					beforeUpload={() => false}
					fileList={fileList}
					maxCount={1}
					onChange={handleFileChange}
				>
					<Button icon={<UploadOutlined />}>Choose JSON export or blueprint string file</Button>
				</Upload>}

				{parseError ? <Alert type="error" showIcon message={parseError} /> : null}
				{unfinished ? <Alert type="error" showIcon message={unfinished.message} description={unfinished.description} /> : null}
				{payload && !snapshot ? (
					<Alert
						type="success"
						showIcon
						message="JSON parsed successfully"
						description={`Platform: ${payload.platform_name || "(not specified in file)"}`}
					/>
				) : null}
				{blueprint && !snapshot ? (
					<Alert
						type="success"
						showIcon
						message="Space-platform blueprint found"
						description={`Label: ${blueprint.description.label || "(none)"} · ${blueprint.description.entityCount} entities · ${blueprint.description.tileCount} tiles · Factorio ${blueprint.description.version}. The game builds a new, paused platform from it, without cargo, fuel or fluids.`}
					/>
				) : null}

				<Select
					aria-label="Destination instance"
					placeholder="Select target instance"
					options={instanceOptions}
					value={targetInstanceId}
					onChange={value => setTargetInstanceId(value)}
					className="se-full-width"
				/>

				<Select
					aria-label="Destination planet"
					placeholder="Select destination planet (optional)"
					options={planetOptions}
					value={targetPlanet}
					onChange={value => setTargetPlanet(value)}
					allowClear
					className="se-full-width"
				/>

				{blueprint ? null : <Input
					value={forceName}
					onChange={event => setForceName(event.target.value)}
					placeholder="Force name (default: player)"
				/>}

				<Input
					value={platformName}
					onChange={event => setPlatformName(event.target.value)}
					placeholder={blueprint ? `Platform name (default: ${blueprint.description.label || "Imported blueprint"})` : "Optional platform name override"}
				/>
			</Space>
		</Modal>
	);
}
