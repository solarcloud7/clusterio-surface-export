import type { HostNodeModel, PlatformModel, InstanceNodeModel, SpaceLocationsRequest } from "../../messages.js";
import type { IControllerPlugin } from "../common/controller-types.js";
import { fileProblems } from "../storage/controller-files.js";
import { getErrorMessage } from "../../helpers.js";
import { recoveryMode } from "../../shared/recovery.js";
import { hasRecordedOutcome } from "../../shared/operation-lifecycle.js";

export function modPackIdOf(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) ? value : null;
}

export function instanceAddress(publicAddress: string | null | undefined, gamePort: number | null): string {
	return gamePort ? `${publicAddress || "localhost"}:${gamePort}` : "";
}

function startTime(instance: { status?: string; startedAtMs?: number }): number | null {
	const started = instance.startedAtMs;
	return instance.status === "running" && typeof started === "number" && Number.isFinite(started) && started > 0 ? started : null;
}

export class PlatformTree {
	private plugin: IControllerPlugin;
	private messages: typeof import("../../messages.js");

	constructor(plugin: IControllerPlugin, messages: typeof import("../../messages.js")) {
		this.plugin = plugin;
		this.messages = messages;
	}

	resolveInstanceName(instanceId: number) {
		try {
			const inst = this.plugin.controller.instances.get(instanceId);
			if (inst?.config) {
				const name = inst.config.get("instance.name");
				return typeof name === "string" && name ? name : null;
			}
		} catch (err: unknown) {
			this.plugin.logger.warn(`Failed to resolve name for instance ${instanceId}: ${getErrorMessage(err)}`);
		}
		return null;
	}

	resolveTargetInstance(id: number) {
		const instance = this.plugin.controller.instances.get(id);
		return instance && !instance.isDeleted ? { id, instance } : null;
	}

	async requestInstancePlatforms(instanceId: number, forceName = "player") {
		try {
			const response = await this.plugin.controller.sendTo(
				{ instanceId },
				new this.messages.InstanceListPlatformsRequest({ forceName }),
			);
			return {
				platforms: Array.isArray(response?.platforms) ? response.platforms : [],
				platformError: response?.platformError ?? null,
				debugMode: response?.debugMode ?? null,
				autoPause: typeof response?.autoPause === "boolean" ? response.autoPause : null,
				tickPaused: typeof response?.tickPaused === "boolean" ? response.tickPaused : null,
				recovery: response?.recovery,
				error: null,
			};
		} catch (err: unknown) {
			return {
				platforms: [],
				error: getErrorMessage(err),
			};
		}
	}

	/** Null when the server does not list the place, or when it cannot say. */
	async findSpaceLocation(instanceId: number, name: string) {
		try {
			const { locations }: ReturnType<typeof SpaceLocationsRequest.Response.fromJSON> = await this.plugin.controller.sendTo({ instanceId }, new this.messages.SpaceLocationsRequest());
			return locations.find(location => location.name === name) ?? null;
		} catch (err: unknown) {
			this.plugin.logger.warn(`Instance ${instanceId} did not say which places are unlocked: ${getErrorMessage(err)}`);
			return null;
		}
	}

	async resolvePlatformUid(instanceId: number, platformIndex: number, forceName: string, expectedUid?: string): Promise<string> {
		if (expectedUid !== undefined) {
			if (typeof expectedUid !== "string" || !expectedUid) throw new Error("Source platform identity is unavailable");
			return expectedUid;
		}
		const response = await this.requestInstancePlatforms(instanceId, forceName);
		const readError = response.error ?? response.platformError;
		if (readError) throw new Error(readError);
		const platform = response.platforms.find((p: PlatformModel) => p.platformIndex === platformIndex && (p.forceName || "player") === forceName);
		if (!platform?.platformUid) throw new Error("Source platform identity is unavailable; refresh before exporting");
		return platform.platformUid;
	}

	applyActiveTransferState(platforms: Array<PlatformModel>, instanceId: number) {
		const withState: PlatformModel[] = platforms.map(platform => ({
			...platform,
			transferId: null,
			transferStatus: "idle",
		}));

		for (const transfer of this.plugin.activeTransfers.values()) {
			if (transfer.sourceInstanceId !== instanceId) {
				continue;
			}
			if (hasRecordedOutcome(transfer.status)) {
				continue;
			}

			for (const platform of withState) {
				if (platform.platformIndex === transfer.platformIndex
					&& (platform.forceName || "player") === (transfer.forceName || "player")
					&& transfer.platformUid && platform.platformUid === transfer.platformUid) {
					platform.transferId = transfer.transferId;
					platform.transferStatus = transfer.status;
				}
			}
		}

		return withState;
	}

	async buildPlatformTree(forceName = "player") {
		const hostNodes = new Map<number, HostNodeModel>();
		for (const host of this.plugin.controller.hosts.values()) {
			if (host.isDeleted) {
				continue;
			}
			const hostId = host.id;
			hostNodes.set(hostId, {
				hostId,
				hostName: host.name,
				connected: Boolean(host.connected),
				instances: [],
			});
		}

		const unassignedInstances: Array<InstanceNodeModel> = [];
		const platformLoads: Array<Promise<void>> = [];

		for (const instance of this.plugin.controller.instances.values()) {
			if (instance.isDeleted) {
				continue;
			}

			const instanceId = instance.id;
			const rawHostId = instance.config.get("instance.assigned_host");
			const parsedHostId = Number(rawHostId);
			const hostId = Number.isInteger(parsedHostId) ? parsedHostId : null;
			const host = hostId !== null ? this.plugin.controller.hosts.get(hostId) : null;
			const rawGamePort = (instance as { gamePort?: number }).gamePort;
			const gamePort = Number.isInteger(rawGamePort) ? rawGamePort as number : null;
			const node: InstanceNodeModel = {
				debugMode: false,
				autoPause: false,
				instanceId,
				instanceName: String(instance.config.get("instance.name") || ""),
				hostId,
				gamePort,
				address: instanceAddress((host as { publicAddress?: string } | null)?.publicAddress, gamePort),
				status: String(instance.status || ""),
				startedAtMs: startTime(instance),
				connected: Boolean(host?.connected),
				platforms: [],
				platformError: null,
				configuredRecoveryMode: recoveryMode(this.plugin.controller.config?.get("surface_export.platform_source_of_truth")),
				planets: this.plugin.gatewayConfig?.appliedPlanetsOf(instanceId) ?? null,
				modPackId: modPackIdOf(instance.config.get("factorio.mod_pack_id")),
			};

			if (hostId !== null && hostNodes.has(hostId)) {
				const hostNode = hostNodes.get(hostId);
				if (hostNode) {
					hostNode.instances.push(node);
				}
			} else {
				unassignedInstances.push(node);
			}

			if (host?.connected && node.status === "running") {
				platformLoads.push((async () => {
					const { platforms, platformError, error, recovery, debugMode, autoPause } = await this.requestInstancePlatforms(instanceId, forceName);
					node.debugMode = debugMode ?? null;
					node.autoPause = autoPause === true;
					node.recovery = recovery;
					node.platforms = this.applyActiveTransferState(platforms, instanceId)
						.sort((a, b) => a.platformName.localeCompare(b.platformName));
					node.platformError = error ?? platformError ?? null;
				})());
			}
		}

		await Promise.all(platformLoads);

		for (const hostNode of hostNodes.values()) {
			hostNode.instances.sort((a, b) => a.instanceName.localeCompare(b.instanceName));
		}
		unassignedInstances.sort((a, b) => a.instanceName.localeCompare(b.instanceName));

		const hosts = Array.from(hostNodes.values())
			.sort((a, b) => a.hostName.localeCompare(b.hostName));

		return { hosts, unassignedInstances, fileProblems: fileProblems(this.plugin) };
	}
}
