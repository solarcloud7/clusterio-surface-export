import type { Controller } from "@clusterio/controller";
import * as messages from "../messages.js";
import type { IControllerPlugin } from "./controller-types.js";
import { getErrorMessage } from "../helpers.js";
import { timed } from "./timing.js";
import { instanceAddress } from "./platform-tree.js";
import { appliedPlanetList } from "../shared/planets.js";
import { GatewayLinks } from "./gateway-links.js";
import { linkKey, linkPair, mayReach, type GatewayLinkPair } from "../shared/gateway-links.js";

export class GatewayConfig {
	constructor(
		private readonly controller: Pick<Controller, "config" | "instances" | "hosts" | "sendTo">,
		private readonly logger: IControllerPlugin["logger"],
		private readonly context: {
			isInstanceOnline(instanceId: number): boolean;
			resolveInstanceName(instanceId: number): string | null;
			appliedPlanetsChanged?(instanceId: number): void;
		},
		private readonly links: GatewayLinks = new GatewayLinks(logger),
	) {}

	private readonly applied = new Map<number, string[]>();
	private stopped = false;

	/**
	 * The controller is shutting down. Its hosts are disconnected one after another, and each
	 * disconnect changes the status of that host's instances, which would push the config to
	 * instances whose own connection is already closing. Nothing is pushed from here on.
	 */
	stop() {
		this.stopped = true;
	}

	recordAppliedPlanets(instanceId: number, planets: unknown): boolean {
		const list = appliedPlanetList(planets);
		if (!list) throw new Error(`Instance ${instanceId} reported an invalid applied planet list`);
		const previous = this.applied.get(instanceId);
		if (previous && JSON.stringify(previous) === JSON.stringify(list)) return false;
		this.applied.set(instanceId, list);
		return true;
	}

	forgetAppliedPlanets(instanceId: number): boolean {
		return this.applied.delete(instanceId);
	}

	appliedPlanetsOf(instanceId: number): string[] | null {
		const list = this.applied.get(instanceId);
		return list ? [...list] : null;
	}

	passengerCarry(): messages.PassengerCarry {
		const config = this.controller.config;
		return {
			armor: config.get("surface_export.passenger_carry_armor") !== false,
			inventory: config.get("surface_export.passenger_carry_inventory") === true,
		};
	}

	private targetAddress(instanceId: number): string {
		const inst = this.controller.instances.get(instanceId);
		if (!inst || inst.isDeleted) return "";
		const hostId = Number(inst.config.get("instance.assigned_host"));
		const host = Number.isInteger(hostId) ? this.controller.hosts.get(hostId) : null;
		return instanceAddress(host?.publicAddress, inst.gamePort ?? null);
	}

	private existingInstances() {
		return [...this.controller.instances.values()].filter(inst => !inst.isDeleted);
	}

	private liveInstances() {
		return this.existingInstances().filter(inst => inst.config.get("surface_export.load_plugin") !== false);
	}

	private instanceName(instanceId: number): string {
		return this.context.resolveInstanceName(instanceId) ?? String(instanceId);
	}

	mayReach(sourceInstanceId: number, targetInstanceId: number): boolean {
		return mayReach(this.links.pairs(), sourceInstanceId, targetInstanceId);
	}

	transferRefusal(sourceInstanceId: number, targetInstanceId: number): string | null {
		if (this.mayReach(sourceInstanceId, targetInstanceId)) return null;
		if (this.links.loadError) {
			return `No server reaches another through its Gateway while the gateway links are unreadable: ${this.links.loadError}.`;
		}
		return `${this.instanceName(sourceInstanceId)} (instance ${sourceInstanceId}) is not linked to ${this.instanceName(targetInstanceId)} `
			+ `(instance ${targetInstanceId}); an administrator links servers on the Gateways page.`;
	}

	listing(): messages.GatewayListingResponse {
		const listing: messages.GatewayListingResponse = { links: this.links.pairs() };
		if (this.links.loadError) listing.linkError = this.links.loadError;
		return listing;
	}

	private planetsOf(instanceId: number): string[] {
		const inst = this.controller.instances.get(instanceId);
		if (!inst || inst.isDeleted) return [];
		return this.appliedPlanetsOf(instanceId) ?? [];
	}

	private resolveTarget(instanceId: number, targetGateway: string): messages.ResolvedGatewayTarget {
		return {
			instanceId,
			instanceName: this.context.resolveInstanceName(instanceId) ?? "(unknown)",
			targetGateway,
			online: this.context.isInstanceOnline(instanceId),
			address: this.targetAddress(instanceId),
			planets: this.planetsOf(instanceId),
		};
	}

	private resolveGateways(sourceInstanceId: number): messages.ResolvedGateway[] {
		const others = this.liveInstances().filter(inst => this.mayReach(sourceInstanceId, inst.id));
		const unlinkedPlanets = [...new Set(this.liveInstances()
			.filter(inst => inst.id !== sourceInstanceId && !this.mayReach(sourceInstanceId, inst.id))
			.flatMap(inst => this.planetsOf(inst.id)))].sort();
		return [
			{
				gatewayName: messages.ONE_GATE_NAME,
				targets: others.map(inst => this.resolveTarget(inst.id, messages.ONE_GATE_NAME)),
				...(unlinkedPlanets.length ? { unlinkedPlanets } : {}),
			},
		];
	}

	private configFor(sourceInstanceId: number): messages.GatewayConfigPayload {
		return {
			gateways: this.resolveGateways(sourceInstanceId),
			activeGatewayNames: [...messages.ONE_GATE_NAMES],
			passengerCarry: this.passengerCarry(),
		};
	}

	private async pushGatewayConfigToInstance(sourceInstanceId: number): Promise<string | null> {
		const interrupted = "controller shutdown interrupted the update";
		if (this.stopped) return interrupted;
		if (!this.context.isInstanceOnline(sourceInstanceId)) {
			return null;
		}
		try {
			const response = await timed("Clusterio request round trip", "round-trip", () => this.controller.sendTo(
				{ instanceId: sourceInstanceId },
				new messages.PushGatewayConfigRequest(this.configFor(sourceInstanceId)),
			)) as { success?: boolean; error?: string } | undefined;
			if (!response?.success) {
				if (this.stopped) return interrupted;
				const reason = response?.error || "the instance rejected the gateway config";
				this.logger.error(`Instance ${sourceInstanceId} did not apply the gateway config: ${reason}`);
				return reason;
			}
			return null;
		} catch (err: unknown) {
			if (this.stopped) return interrupted;
			const reason = getErrorMessage(err);
			this.logger.error(`Failed to push gateway config to instance ${sourceInstanceId}: ${reason}`);
			return reason;
		}
	}

	async pushGatewayConfigToAllSources(): Promise<Map<number, string | null>> {
		const results = new Map<number, string | null>();
		if (this.stopped) return results;
		for (const inst of this.liveInstances()) {
			const error = await this.pushGatewayConfigToInstance(inst.id);
			if (this.stopped) break;
			results.set(inst.id, error);
		}
		return results;
	}

	async handleGetGatewaysRequest(_request: Record<string, never>) {
		return this.listing();
	}

	async handleSetGatewayLinkRequest(request: { link?: GatewayLinkPair[]; unlink?: GatewayLinkPair[] }): Promise<messages.SimpleResponse> {
		const link = request.link ?? [];
		const unlink = request.unlink ?? [];
		if (!link.length && !unlink.length) return { success: false, error: "No links in the request" };
		const actions = new Map<string, "link" | "unlink">();
		for (const [action, pairs] of [["link", link], ["unlink", unlink]] as const) {
			for (const pair of pairs) {
				const [a, b]: unknown[] = Array.isArray(pair) ? pair : [];
				if (typeof a !== "number" || typeof b !== "number" || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return { success: false, error: `Invalid instance pair ${JSON.stringify(pair)}` };
				if (a === b) return { success: false, error: `A server cannot be linked to itself (instance ${a})` };
				if (action === "link") {
					const unknown = [a, b].find(id => { const inst = this.controller.instances.get(id); return !inst || inst.isDeleted; });
					if (unknown !== undefined) return { success: false, error: `Unknown instance ${unknown}` };
					const off = [a, b].find(id => this.controller.instances.get(id)?.config.get("surface_export.load_plugin") === false);
					if (off !== undefined) {
						return { success: false, error: `Instance '${off}' does not load the surface_export plugin, so it cannot be linked` };
					}
				}
				const key = linkKey(a, b);
				if (actions.get(key) && actions.get(key) !== action) {
					return { success: false, error: `Instances ${a} and ${b} are both linked and unlinked in one request` };
				}
				actions.set(key, action);
			}
		}
		let changed: GatewayLinkPair[];
		try {
			changed = await this.links.change({ link: link.map(([a, b]) => linkPair(a, b)), unlink: unlink.map(([a, b]) => linkPair(a, b)) });
		} catch (err: unknown) {
			return { success: false, error: getErrorMessage(err) };
		}
		if (!changed.length) return { success: true };
		this.logger.info("Gateway links changed by an administrator: " + changed.map(([a, b]) =>
			`${actions.get(linkKey(a, b))}ed ${this.instanceName(a)} (instance ${a}) and ${this.instanceName(b)} (instance ${b})`).join("; "));
		const failures: string[] = [];
		for (const instanceId of [...new Set(changed.flat())].sort((x, y) => x - y)) {
			const error = await this.pushGatewayConfigToInstance(instanceId);
			if (error) failures.push(`instance ${instanceId} (${error})`);
		}
		return failures.length
			? { success: true, error: `Saved, but still running the previous gateway config: ${failures.join("; ")}` }
			: { success: true };
	}

	async forgetDeletedInstance(instanceId: number): Promise<GatewayLinkPair[]> {
		const pairs = this.links.pairs().filter(pair => pair.includes(instanceId));
		if (!pairs.length) return [];
		try {
			const removed = await this.links.change({ link: [], unlink: pairs });
			if (removed.length) {
				this.logger.info(`Removed ${removed.length} gateway link(s) of deleted instance ${instanceId}: `
					+ removed.map(([a, b]) => `${a} and ${b}`).join("; "));
			}
			return removed;
		} catch (err: unknown) {
			this.logger.error(`The gateway links of deleted instance ${instanceId} could not be removed (${getErrorMessage(err)}); `
				+ "they stay stored and offer nothing while the instance is deleted");
			return [];
		}
	}

	async handleGetGatewayConfigRequest(request: { instanceId: number; planets?: string[] }, source?: { id: number }) {
		if (request.planets !== undefined) {
			if (!source || source.id !== request.instanceId) throw new Error("Applied planets instance identity mismatch");
			if (this.recordAppliedPlanets(request.instanceId, request.planets)) this.appliedPlanetsChanged(request.instanceId);
		}
		return this.configFor(Number(request.instanceId));
	}

	private appliedPlanetsChanged(instanceId: number) {
		this.context.appliedPlanetsChanged?.(instanceId);
		void this.pushGatewayConfigToAllSources().then(results => {
			for (const [sourceInstanceId, error] of results) {
				if (error) this.logger.warn(`Planet refresh after instance ${instanceId} reported its planets failed for instance ${sourceInstanceId}: ${error}`);
			}
		}, (err: unknown) => this.logger.warn(`Planet refresh after instance ${instanceId} reported its planets failed: ${getErrorMessage(err)}`));
	}
}
