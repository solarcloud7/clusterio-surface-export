import type { Controller } from "@clusterio/controller";
import * as messages from "../messages.js";
import { getErrorMessage } from "../helpers.js";
import { timed } from "./timing.js";
import { instanceAddress } from "./platform-tree.js";
import { PortalSlots, type PortalHolderChange } from "./portal-slots.js";
import { appliedPlanetList } from "../shared/planets.js";
import { GatewayLinks } from "./gateway-links.js";
import { linkKey, linkPair, mayReach, type GatewayLinkPair } from "../shared/gateway-links.js";
import { PORTAL_COLOURS, PORTAL_SLOT_COUNT, portalColour, portalColourName, portalGatewayName, type PortalAssignment } from "../shared/portals.js";

export class GatewayConfig {
	constructor(
		private readonly controller: Pick<Controller, "config" | "instances" | "hosts" | "sendTo">,
		private readonly logger: messages.IControllerPlugin["logger"],
		private readonly context: {
			isInstanceOnline(instanceId: number): boolean;
			resolveInstanceName(instanceId: number): string | null;
			appliedPlanetsChanged?(instanceId: number): void;
		},
		private readonly slots: PortalSlots = new PortalSlots(logger),
		private readonly links: GatewayLinks = new GatewayLinks(logger),
	) {}

	private readonly applied = new Map<number, string[]>();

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
		const config = this.controller.config as { get(key: string): unknown };
		return {
			armor: config.get("surface_export.passenger_carry_armor") !== false,
			inventory: config.get("surface_export.passenger_carry_inventory") === true,
		};
	}

	discordInvite(): string {
		const value = (this.controller.config as { get(key: string): unknown }).get("surface_export.discord_invite");
		return typeof value === "string" ? value.trim() : "";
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

	private assignedPortals(): Array<{ slot: number; instanceId: number }> {
		const live = this.liveInstances().map(inst => inst.id);
		this.slots.reconcile(live, this.existingInstances().map(inst => inst.id));
		const liveSet = new Set(live);
		return this.slots.assignments().filter(entry => liveSet.has(entry.instanceId));
	}

	async settle(): Promise<void> {
		await this.slots.settle(this.liveInstances().map(inst => inst.id), this.existingInstances().map(inst => inst.id));
	}

	portalOf(instanceId: number): PortalAssignment | null {
		const entry = this.assignedPortals().find(portal => portal.instanceId === instanceId);
		return entry ? { slot: entry.slot, colour: portalColour(entry.slot), label: this.instanceName(instanceId) } : null;
	}

	private warnHolderChanges(changes: PortalHolderChange[]) {
		for (const change of changes) {
			this.logger.warn(`The ${portalColourName(portalColour(change.slot))} portal now leads to ${this.instanceName(change.instanceId)} `
				+ `(instance ${change.instanceId}) instead of ${this.instanceName(change.previousInstanceId)} (instance ${change.previousInstanceId}); `
				+ "schedules that stop there now travel to the new server");
		}
	}

	private pluginOffPortals(): Array<{ slot: number; instanceId: number }> {
		const live = new Set(this.liveInstances().map(inst => inst.id));
		const existing = new Set(this.existingInstances().map(inst => inst.id));
		return this.slots.assignments().filter(entry => existing.has(entry.instanceId) && !live.has(entry.instanceId));
	}

	private portalListing(entry: { slot: number; instanceId: number }): messages.PortalListing {
		return {
			slot: entry.slot,
			colour: portalColour(entry.slot),
			gatewayName: portalGatewayName(entry.slot),
			instanceId: entry.instanceId,
			instanceName: this.instanceName(entry.instanceId),
		};
	}

	portals(): Omit<messages.PortalListingResponse, "links" | "linkError"> {
		const portals = this.assignedPortals().map(entry => this.portalListing(entry));
		const pluginOff = this.slots.loadError ? [] : this.pluginOffPortals().map(entry => this.portalListing(entry));
		const unassigned = this.slots.loadError ? [] : this.slots.unassigned(this.liveInstances().map(inst => inst.id))
			.map(instanceId => ({ instanceId, instanceName: this.instanceName(instanceId) }));
		const retired = this.slots.loadError ? [] : this.slots.retired().map(entry => ({
			slot: entry.slot,
			colour: portalColour(entry.slot),
			gatewayName: portalGatewayName(entry.slot),
			formerInstanceId: entry.previousInstanceId,
			formerInstanceName: this.instanceName(entry.previousInstanceId),
		}));
		return this.slots.loadError
			? { portals, pluginOff, unassigned, retired, error: this.slots.loadError }
			: { portals, pluginOff, unassigned, retired };
	}

	mayReach(sourceInstanceId: number, targetInstanceId: number): boolean {
		return mayReach(this.links.pairs(), sourceInstanceId, targetInstanceId);
	}

	portalLeadsTo(gatewayName: string, sourceInstanceId: number, targetInstanceId: number): boolean {
		return sourceInstanceId !== targetInstanceId
			&& this.assignedPortals().some(portal => portal.instanceId === targetInstanceId && portalGatewayName(portal.slot) === gatewayName);
	}

	transferRefusal(sourceInstanceId: number, targetInstanceId: number, viaPortal: string | null): string | null {
		if (this.mayReach(sourceInstanceId, targetInstanceId)) return null;
		if (viaPortal !== null && this.portalLeadsTo(viaPortal, sourceInstanceId, targetInstanceId)) return null;
		if (this.links.loadError) {
			return `No server reaches another through its Gateway while the gateway links are unreadable; `
				+ `only the coloured portal that leads to a server still reaches it: ${this.links.loadError}.`;
		}
		return `${this.instanceName(sourceInstanceId)} (instance ${sourceInstanceId}) is not linked to ${this.instanceName(targetInstanceId)} `
			+ `(instance ${targetInstanceId}); an administrator links servers on the Gateways page.`;
	}

	listing(): messages.PortalListingResponse {
		const listing: messages.PortalListingResponse = { ...this.portals(), links: this.links.pairs() };
		if (this.links.loadError) listing.linkError = this.links.loadError;
		return listing;
	}

	activeGatewayNamesFor(sourceInstanceId: number): string[] {
		const names = [...messages.ONE_GATE_NAMES];
		for (const portal of this.assignedPortals()) {
			if (portal.instanceId !== sourceInstanceId) names.push(portalGatewayName(portal.slot));
		}
		return names;
	}

	ownGatewayNameFor(sourceInstanceId: number): string | undefined {
		const own = this.assignedPortals().find(portal => portal.instanceId === sourceInstanceId);
		return own ? portalGatewayName(own.slot) : undefined;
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
			...this.assignedPortals().filter(portal => portal.instanceId !== sourceInstanceId).map(portal => ({
				gatewayName: portalGatewayName(portal.slot),
				targets: [this.resolveTarget(portal.instanceId, messages.ONE_GATE_NAME)],
			})),
		];
	}

	private configFor(sourceInstanceId: number): messages.GatewayConfigPayload {
		const config: messages.GatewayConfigPayload = {
			gateways: this.resolveGateways(sourceInstanceId),
			activeGatewayNames: this.activeGatewayNamesFor(sourceInstanceId),
			passengerCarry: this.passengerCarry(),
			discordInvite: this.discordInvite(),
		};
		const own = this.ownGatewayNameFor(sourceInstanceId);
		if (own) config.ownGatewayName = own;
		return config;
	}

	private async pushGatewayConfigToInstance(sourceInstanceId: number): Promise<string | null> {
		if (!this.context.isInstanceOnline(sourceInstanceId)) {
			return null;
		}
		try {
			const response = await timed("Clusterio request round trip", "round-trip", () => this.controller.sendTo(
				{ instanceId: sourceInstanceId },
				new messages.PushGatewayConfigRequest(this.configFor(sourceInstanceId)),
			)) as { success?: boolean; error?: string } | undefined;
			if (!response?.success) {
				const reason = response?.error || "the instance rejected the gateway config";
				this.logger.error(`Instance ${sourceInstanceId} did not apply the gateway config: ${reason}`);
				return reason;
			}
			return null;
		} catch (err: unknown) {
			const reason = getErrorMessage(err);
			this.logger.error(`Failed to push gateway config to instance ${sourceInstanceId}: ${reason}`);
			return reason;
		}
	}

	async pushGatewayConfigToAllSources(): Promise<Map<number, string | null>> {
		await this.settle();
		const results = new Map<number, string | null>();
		for (const inst of this.liveInstances()) {
			results.set(inst.id, await this.pushGatewayConfigToInstance(inst.id));
		}
		return results;
	}

	private resolvePortal(value: string): number {
		const text = String(value).trim().toLowerCase();
		const slot = /^[1-9]$/.test(text) ? Number(text) : PORTAL_COLOURS.indexOf(text as typeof PORTAL_COLOURS[number]) + 1;
		if (!(slot >= 1 && slot <= PORTAL_SLOT_COUNT)) {
			throw new Error(`Unknown portal '${value}': use 1-${PORTAL_SLOT_COUNT} or ${PORTAL_COLOURS.join(", ")}`);
		}
		return slot;
	}

	private resolveServer(value: string): number {
		const text = String(value).trim();
		const all = [...this.controller.instances.values()].filter(inst => !inst.isDeleted);
		const byId = /^-?\d+$/.test(text) ? all.filter(inst => inst.id === Number(text)) : [];
		const matches = byId.length ? byId : all.filter(inst => this.context.resolveInstanceName(inst.id) === text);
		if (matches.length === 0) throw new Error(`Unknown instance '${value}'`);
		if (matches.length > 1) throw new Error(`Instance name '${value}' is shared by several instances; use the instance id`);
		const inst = matches[0];
		if (inst.config.get("surface_export.load_plugin") === false) {
			throw new Error(`Instance '${value}' does not load the surface_export plugin, so it cannot hold a portal`);
		}
		return inst.id;
	}

	async handleSetPortalRequest(request: { action: "assign" | "release"; portal: string; instance?: string }) {
		const slot = this.resolvePortal(request.portal);
		await this.settle();
		const name = portalColourName(portalColour(slot));
		if (request.action === "assign") {
			if (request.instance === undefined) throw new Error("assign needs an instance");
			const instanceId = this.resolveServer(request.instance);
			const off = this.pluginOffPortals().find(entry => entry.slot === slot);
			if (off) {
				throw new Error(`The ${name} portal is held by ${this.instanceName(off.instanceId)} (instance ${off.instanceId}), `
					+ "whose surface_export plugin is off; release it first");
			}
			this.warnHolderChanges(await this.slots.assign(slot, instanceId));
			this.logger.info(`The ${name} portal was assigned to ${this.instanceName(instanceId)} (instance ${instanceId}) by an administrator`);
		} else {
			const former = await this.slots.release(slot);
			this.logger.warn(`The ${name} portal no longer leads to ${this.instanceName(former)} (instance ${former}); `
				+ "it stays locked until an administrator assigns it");
		}
		for (const [sourceInstanceId, error] of await this.pushGatewayConfigToAllSources()) {
			if (error) this.logger.warn(`Portal change could not reach instance ${sourceInstanceId}: ${error}`);
		}
		return this.listing();
	}

	async handleGetGatewaysRequest(_request: Record<string, never>) {
		await this.settle();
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
		await this.settle();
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
