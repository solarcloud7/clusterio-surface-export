import type { LocationIconResponse } from "../../shared/messages/gateways.js";
import { FailureLog, stackOf } from "../common/failure-log.js";

const EXPECTED_ABSENCE_CODES = new Set(["SELECTION_UNAVAILABLE", "NOT_FOUND", "CLOSED", "STALE"]);
const MAX_NAME_LENGTH = 200;

interface AssetSnapshotLike {
	readonly identity: string;
	readonly packId?: number;
	getIcon(query: { category: string; name: string }): Promise<{
		readonly width: number;
		readonly height: number;
		toPNG(): Promise<Uint8Array>;
	} | undefined>;
	assertCurrent(): void;
}

interface AssetPackLike {
	snapshot(): Promise<AssetSnapshotLike>;
}

interface AssetConnectionLike {
	principal(): AssetPackLike;
	forPack(id: number): AssetPackLike;
	forInstance(id: number): AssetPackLike;
	close(): Promise<void>;
}

export interface AssetLibraryModuleLike {
	AssetLibrary?: {
		connect(context: AssetLibraryHostContext): Promise<AssetConnectionLike>;
	};
}

export interface AssetLibraryHostContext {
	logger?: { warn(message: string): unknown };
	plugin?: { readonly name: string };
	controller: {
		hooks?: Record<string, { attach(name: string, handler: (...args: unknown[]) => unknown): unknown; detach(name: string): unknown } | undefined>;
		modPacks: { get(id: number): unknown };
		instances: { get(id: number): unknown };
		config: { get(field: string): unknown };
		pluginInfos?: readonly { name: string; controllerEntrypoint?: string }[];
		loadedPlugins?: { has(info: unknown): boolean };
	};
	plugins?: { checkEnabled(name: string): boolean; waitFor(name: string, timeoutMs?: number): Promise<unknown> };
}

type AssetLibraryLoader = () => Promise<AssetLibraryModuleLike>;

function errorCodeOf(error: unknown): string | undefined {
	if (!error || typeof error !== "object") return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

function isMissingPackage(error: unknown): boolean {
	const code = errorCodeOf(error);
	return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

function defaultLoadLibrary(): Promise<AssetLibraryModuleLike> {
	// Keep the package name dynamic so Surface Export builds and runs cleanly when the optional peer is absent.
	const pkg = "@solarcloud7/clusterio-asset-library";
	return import(pkg) as Promise<AssetLibraryModuleLike>;
}

export class AssetLibraryIcons {
	private connection: AssetConnectionLike | null = null;
	private readonly failures = new FailureLog();
	private readonly loadLibrary: AssetLibraryLoader;

	constructor(
		private readonly context?: AssetLibraryHostContext,
		options?: { loadLibrary?: AssetLibraryLoader },
	) {
		this.loadLibrary = options?.loadLibrary ?? defaultLoadLibrary;
	}

	async connect(): Promise<void> {
		if (!this.context?.controller) return;
		try {
			const loaded = await this.loadLibrary();
			const assetLibrary = loaded?.AssetLibrary;
			if (!assetLibrary || typeof assetLibrary.connect !== "function") {
				this.connection = null;
				return;
			}
			this.connection = await assetLibrary.connect(this.context);
			this.failures.worked("connect");
		} catch (error: unknown) {
			this.connection = null;
			if (isMissingPackage(error)) return;
			if (this.failures.isNew("connect", error)) {
				this.context.logger?.warn(`Asset Library icons disabled: ${stackOf(error)}`);
			}
		}
	}

	async getLocationIcon(query: { name: string; instanceId?: number | null; modPackId?: number | null }): Promise<LocationIconResponse> {
		if (!this.connection || !this.context?.controller) return { available: false };
		const name = query?.name;
		if (typeof name !== "string" || name.length === 0 || name.length > MAX_NAME_LENGTH) {
			return { available: false };
		}

		let pack: AssetPackLike;
		if (typeof query.instanceId === "number" && Number.isInteger(query.instanceId)) {
			const instance = this.context.controller.instances.get(query.instanceId) as { isDeleted?: boolean; status?: string } | undefined;
			if (!instance || instance.isDeleted || instance.status === "deleted") return { available: false };
			pack = this.connection.forInstance(query.instanceId);
		} else if (typeof query.modPackId === "number" && Number.isInteger(query.modPackId)) {
			pack = this.connection.forPack(query.modPackId);
		} else {
			pack = this.connection.principal();
		}

		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				const snapshot = await pack.snapshot();
				const image = await snapshot.getIcon({ category: "space-location", name });
				if (!image) {
					snapshot.assertCurrent();
					return { available: false };
				}
				const png = await image.toPNG();
				snapshot.assertCurrent();
				return {
					available: true,
					pngBase64: Buffer.from(png).toString("base64"),
					width: image.width,
					height: image.height,
					...(snapshot.packId !== undefined ? { packId: snapshot.packId } : {}),
					identity: snapshot.identity,
				};
			} catch (error: unknown) {
				const code = errorCodeOf(error);
				if (code === "STALE" && attempt === 0) continue;
				if (code && EXPECTED_ABSENCE_CODES.has(code)) return { available: false };
				if (this.failures.isNew(`icon:${name}`, error)) {
					this.context.logger?.warn(`Asset Library icon lookup failed for "${name}": ${stackOf(error)}`);
				}
				return { available: false };
			}
		}
		return { available: false };
	}

	async close(): Promise<void> {
		const current = this.connection;
		this.connection = null;
		if (!current) return;
		try {
			await current.close();
		} catch (error: unknown) {
			this.context?.logger?.warn(`Asset Library shutdown failed: ${stackOf(error)}`);
		}
	}
}
