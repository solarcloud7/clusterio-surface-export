import * as lib from "@clusterio/lib";
import type * as messages from "../../messages.js";
import { getErrorMessage } from "../../helpers.js";
import type { IControllerPlugin } from "../common/controller-types.js";
import type { LineageRegistry } from "../lineage/lineage-registry.js";

type Host = Pick<IControllerPlugin, "controller" | "platformTree" | "platformStorage" | "activeTransfers" | "auditIndex">
	& { logger: Pick<lib.Logger, "audit">; lineageRegistry: LineageRegistry };
type Answer = { success?: boolean; error?: string | null; outcomeUnknown?: boolean; refused?: boolean; status?: string };
type Work<Request, Response> = (request: Request) => Promise<Response>;

/** For text that a request or a ship brings along: one line, whatever is in it, and by default not longer than a name. */
function quoted(value: unknown, length = 100): string {
	return JSON.stringify(String(value).slice(0, length)).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, character => `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

/**
 * Wraps the handlers of the requests with which a user moves, copies or decides about a ship. Each request writes one audit
 * line after it was accepted or refused, with the reason if it was not accepted. The reason is cut, because it can quote a
 * whole blueprint. Clusterio itself logs a missing permission.
 */
export function logUserActions(host: Host) {
	const server = (id: number) => {
		const name = host.platformTree.resolveInstanceName(id);
		return name === null ? `an unknown server (${id})` : `${quoted(name)} (${id})`;
	};
	const ship = (name: unknown, platformIndex?: number | null) => {
		const number = platformIndex ? `platform ${platformIndex}` : null;
		if (typeof name !== "string" || !name) return number ?? "a ship without a known name";
		return number ? `${quoted(name)} (${number})` : quoted(name);
	};
	const operation = (id: string | null | undefined) => id ? `, operation ${quoted(id)}` : "";

	/** `describe` runs after the request, when the answer has given the ship its name and the operation its number. */
	const logged = <Request, Response extends Answer>(describe: (request: Request, answer?: Response) => string, work: Work<Request, Response>,
		done = (answer: Response) => answer.success) =>
		async (request: Request, source: lib.Address): Promise<Response> => {
			if (source.type !== lib.Address.control) return work(request);
			// Asked before the work: the user can be gone when a long download ends.
			const name = host.controller.wsServer.controlConnections.get(source.id)?.user.name;
			const write = (outcome: string, answer?: Response, reason?: string | null) =>
				host.logger.audit(`${name === undefined ? "An unknown user" : `User ${quoted(name)}`}: ${describe(request, answer)}: ${outcome}${reason ? `, ${quoted(reason, 300)}` : ""}`);
			let answer: Response;
			try { answer = await work(request); }
			catch (error) { write("did not succeed", undefined, getErrorMessage(error)); throw error; }
			const outcome = answer.outcomeUnknown ? "the result is unknown" : answer.status === "in_progress" && !answer.refused ? "not finished"
				: done(answer) ? "accepted" : "did not succeed";
			write(outcome, answer, outcome === "accepted" ? null : answer.error);
			return answer;
		};

	return {
		startTransfer: <Response extends Answer & { transferId?: string }>(work: Work<messages.StartPlatformTransferRequest, Response>) => logged((request, answer) => {
			const name = host.activeTransfers.get(answer?.transferId ?? "")?.platformName ?? request.platformName;
			return `transfer of ${ship(name, request.sourcePlatformIndex)} from ${server(request.sourceInstanceId)} to ${server(request.targetInstanceId)}${operation(answer?.transferId)}`;
		}, work),
		transferExport: <Response extends Answer>(work: Work<messages.TransferPlatformRequest, Response>) => logged(request => {
			const known = host.platformStorage.get(request.exportId);
			return `transfer of ${ship(known?.platformName, known?.platformIndex)}${known ? ` from ${server(known.instanceId)}` : ""} to ${server(request.targetInstanceId)}${operation(request.exportId)}`;
		}, work),
		importOrRestore: <Response extends Answer & { operationId?: string; platformName?: string | null }>(work: Work<messages.ImportUploadedExportRequest, Response>) => logged((request, answer) => {
			const { restoreExportId } = request;
			const name = answer?.platformName ?? request.platformName ?? (restoreExportId ? host.platformStorage.get(restoreExportId)?.platformName : request.exportData.platform_name);
			const id = answer?.operationId ?? (restoreExportId ? `restore:${request.restoreRequestId}` : null);
			return `${restoreExportId ? "restore" : "import"} of ${ship(name)} from ${restoreExportId ? `the stored export ${quoted(restoreExportId)}` : "a file"} to ${server(request.targetInstanceId)}${operation(id)}`;
		}, work),
		buildBlueprint: <Response extends Answer & { platformName?: string; report?: { platformIndex?: number | null } | null }>(work: Work<messages.ImportBlueprintRequest, Response>) =>
			logged((request, answer) =>
				`blueprint build of ${ship(answer?.platformName ?? request.platformName, answer?.report?.platformIndex)} on ${server(request.targetInstanceId)}`, work),
		downloadShip: <Response extends Answer & { operationId?: string; platformName?: string }>(work: Work<messages.ExportPlatformForDownloadRequest, Response>) => logged((request, answer) =>
			`download of ${ship(answer?.platformName, request.sourcePlatformIndex)} from ${server(request.sourceInstanceId)}${operation(answer?.operationId)}`, work),
		downloadExport: <Response extends Answer>(work: Work<messages.GetStoredExportRequest, Response>) => logged(request => {
			const known = host.platformStorage.get(request.exportId);
			return `download of ${ship(known?.platformName, known?.platformIndex)}${known ? ` from ${server(known.instanceId)}` : ""}${operation(request.exportId)}`;
		}, work),
		changeLinks: <Response extends Answer>(work: Work<messages.SetGatewayLinkRequest, Response>) => logged(request => {
			const pairs = (["link", "unlink"] as const).flatMap(action => (request[action] ?? []).map(([a, b]) => `${action} ${server(a)} and ${server(b)}`));
			return `change of the links between servers (${pairs.join("; ")})`;
		}, work),
		decide: <Response extends Answer>(work: Work<messages.ResolvePlatformLineageRequest, Response>) => logged(request => {
			const name = host.lineageRegistry.resolution(request.requestId)?.platformName;
			return `decision ${quoted(request.action)} about the quarantined ship ${ship(name, request.platformIndex)} on ${server(request.instanceId)}${operation(request.requestId)}`;
		}, work),
		abandonDecision: <Response extends Answer>(work: Work<messages.AbandonPlatformResolutionRequest, Response>) => logged(request => {
			const record = host.lineageRegistry.resolution(request.requestId);
			return `abandon of the decision ${record ? `${quoted(record.action)} about the quarantined ship ${ship(record.platformName, record.platformIndex)} on ${server(record.instanceId)}`
				: "about a quarantined ship"}${operation(request.requestId)}`;
			// An abandoned decision ends as failed. A completed one was too late to abandon.
		}, work, answer => answer.status === "failed"),
		closeUpload: <Response extends Answer>(work: Work<messages.CloseUnknownUploadRequest, Response>) => logged(request => {
			const known = host.activeTransfers.get(request.operationId) ?? host.auditIndex.get(request.operationId);
			return `close of the import of ${ship(known?.platformName)}${known ? ` to ${server(known.targetInstanceId)}` : ""} without its result${operation(request.operationId)}`;
		}, work),
	};
}
