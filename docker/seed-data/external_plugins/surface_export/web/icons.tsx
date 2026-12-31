import React from "react";
import { FactorioIcon, useDefaultModPack, useExportPrototypeMetadata, useModPacks } from "@clusterio/web_ui";
import type { PrototypeMetadataEntry } from "@clusterio/web_ui";
import { hasIconExport, selectIconPack } from "../shared/icon-pack.js";
import { selectNavigableLocationNames, selectPlanetNames } from "../shared/planets.js";
import type { SpaceConnectionLike } from "../shared/planets.js";
import type { LocationIconResponse } from "../messages.js";

type Metadata = Map<string, Map<string, PrototypeMetadataEntry>> | undefined;

function findEntry(metadata: Metadata, name: string, preferTypes?: string[]): PrototypeMetadataEntry | undefined {
	if (!metadata) {
		return undefined;
	}
	if (preferTypes) {
		for (const type of preferTypes) {
			const entry = metadata.get(type)?.get(name);
			if (entry) {
				return entry;
			}
		}
	}
	for (const typeMap of metadata.values()) {
		const entry = typeMap.get(name);
		if (entry) {
			return entry;
		}
	}
	return undefined;
}

type IconScopeValue = { modPackId: number | null; instanceId: number | null };
const IconPackContext = React.createContext<IconScopeValue>({ modPackId: null, instanceId: null });

export type LocationIconQuery = { name: string; instanceId?: number | null; modPackId?: number | null };
export type LocationIconLoader = (query: LocationIconQuery) => Promise<LocationIconResponse>;
const LocationIconContext = React.createContext<LocationIconLoader | null>(null);
const locationIconCaches = new WeakMap<LocationIconLoader, Map<string, LocationIconResponse>>();

function iconCacheFor(loader: LocationIconLoader): Map<string, LocationIconResponse> {
	let cache = locationIconCaches.get(loader);
	if (!cache) {
		cache = new Map();
		locationIconCaches.set(loader, cache);
	}
	return cache;
}

export function LocationIconProvider({ loader, children }: { loader: LocationIconLoader | null; children: React.ReactNode }) {
	return <LocationIconContext.Provider value={loader}>{children}</LocationIconContext.Provider>;
}

export function IconPackScope({ modPackId, instanceId, children }: {
	modPackId?: number | null;
	instanceId?: number | null;
	children: React.ReactNode;
}) {
	const value = React.useMemo(
		() => ({ modPackId: modPackId ?? null, instanceId: instanceId ?? null }),
		[modPackId, instanceId],
	);
	return <IconPackContext.Provider value={value}>{children}</IconPackContext.Provider>;
}

function useProtoLookup() {
	const { modPackId: scopedId } = React.useContext(IconPackContext);
	const defaultPack = useDefaultModPack();
	const [packs] = useModPacks();
	const modPack = React.useMemo(() => selectIconPack(scopedId, defaultPack, packs.values()), [scopedId, defaultPack, packs]);
	const metadata = useExportPrototypeMetadata(modPack);
	return { modPack, modPackId: modPack?.id, metadata };
}

function useEnhancedLocationIcon(name: string): LocationIconResponse | null {
	const loader = React.useContext(LocationIconContext);
	const { modPackId, instanceId } = React.useContext(IconPackContext);
	const cacheKey = `${instanceId ?? ""}|${modPackId ?? ""}|${name}`;
	const [state, setState] = React.useState<{ key: string; icon: LocationIconResponse | null }>(() => {
		if (!loader) return { key: cacheKey, icon: null };
		return { key: cacheKey, icon: iconCacheFor(loader).get(cacheKey) ?? null };
	});

	React.useEffect(() => {
		if (!loader) {
			setState({ key: cacheKey, icon: null });
			return undefined;
		}
		const cache = iconCacheFor(loader);
		const cached = cache.get(cacheKey);
		if (cached) {
			setState({ key: cacheKey, icon: cached });
			return undefined;
		}
		setState({ key: cacheKey, icon: null });
		let active = true;
		void loader({ name, instanceId, modPackId }).then(
			result => {
				if (!result || typeof result.available !== "boolean") return;
				cache.set(cacheKey, result);
				if (active) setState({ key: cacheKey, icon: result });
			},
			err => {
				console.warn(`surface_export: location icon lookup failed for "${name}"`, err);
			},
		);
		return () => { active = false; };
	}, [loader, cacheKey, name, instanceId, modPackId]);

	return state.key === cacheKey ? state.icon : null;
}

function useNavigableLocationNames(): string[] | null {
	const { modPack } = useProtoLookup();
	const [names, setNames] = React.useState<string[] | null>(null);

	const asset = (modPack as { exportManifest?: { assets?: Record<string, string> } } | undefined)
		?.exportManifest?.assets?.prototypes;

	React.useEffect(() => {
		if (!asset) {
			setNames(null);
			return undefined;
		}
		let live = true;
		void (async () => {
			try {
				const response = await fetch(`/static/${asset}`);
				if (!response.ok) {
					throw new Error(`HTTP ${response.status}`);
				}
				const prototypes = await response.json() as Record<string, Record<string, SpaceConnectionLike>>;
				const connections = prototypes["space-connection"];
				if (!connections) {
					throw new Error("the export has no space-connection prototypes");
				}
				if (live) {
					setNames(selectNavigableLocationNames(Object.values(connections)));
				}
			} catch (err: unknown) {
				console.warn(
					"surface_export: could not read the space-connection graph; "
					+ "falling back to listing planets, which offers unreachable surfaces and omits gateways",
					err,
				);
				if (live) {
					setNames(null);
				}
			}
		})();
		return () => { live = false; };
	}, [asset]);

	return names;
}

const FACTORIO_ICON_NATURAL_PX = 32;

type ProtoIconProps = { name: string; size?: number; title?: string; preferTypes?: string[] };

export function ProtoIcon({ name, size = FACTORIO_ICON_NATURAL_PX, title, preferTypes }: ProtoIconProps) {
	const { modPack, modPackId, metadata } = useProtoLookup();
	const prototype = findEntry(metadata, name, preferTypes);
	const scale = size / FACTORIO_ICON_NATURAL_PX;
	const loading = hasIconExport(modPack) && !metadata;
	const missing = prototype || loading ? null : hasIconExport(modPack)
		? `${name}: no icon in mod pack "${modPack?.name}"`
		: `${name}: icons are not exported for ${modPack ? `mod pack "${modPack.name}"` : "any mod pack"}`;
	return (
		<span
			title={missing ?? title ?? name}
			style={{
				display: "inline-block",
				width: size,
				height: size,
				overflow: "hidden",
				verticalAlign: "middle",
				flexShrink: 0,
			}}
		>
			<span
				style={{
					display: "block",
					width: FACTORIO_ICON_NATURAL_PX,
					height: FACTORIO_ICON_NATURAL_PX,
					transform: `scale(${scale})`,
					transformOrigin: "top left",
				}}
			>
				<FactorioIcon modPackId={modPackId} prototype={prototype} />
			</span>
		</span>
	);
}

type IconProps = { name: string; size?: number; title?: string };

export function PlanetIcon({ name, size = FACTORIO_ICON_NATURAL_PX, title }: IconProps) {
	const enhanced = useEnhancedLocationIcon(name);
	if (enhanced?.available && enhanced.pngBase64) {
		return (
			<span
				title={title ?? name}
				style={{
					display: "inline-block",
					width: size,
					height: size,
					overflow: "hidden",
					verticalAlign: "middle",
					flexShrink: 0,
				}}
			>
				<img
					src={`data:image/png;base64,${enhanced.pngBase64}`}
					alt=""
					width={size}
					height={size}
					data-icon-source="asset-library"
					data-icon-pack-id={enhanced.packId}
					style={{ display: "block", width: size, height: size, objectFit: "contain" }}
				/>
			</span>
		);
	}
	return <ProtoIcon preferTypes={["planet", "space-location"]} name={name} size={size} title={title} />;
}
export const ItemIcon = (props: IconProps) => <ProtoIcon preferTypes={["item"]} {...props} />;
export const FluidIcon = (props: IconProps) => <ProtoIcon preferTypes={["fluid"]} {...props} />;
export const EntityIcon = (props: IconProps) => <ProtoIcon {...props} />;

export function usePlanetOptions(instanceId?: number | null, modPackId?: number | null) {
	const { metadata } = useProtoLookup();
	const navigable = useNavigableLocationNames();
	return React.useMemo(() => {
		const buckets = [...(metadata?.values() ?? [])].map(typeMap => typeMap.values());
		return (navigable ?? selectPlanetNames(buckets))
			.map(name => ({
				value: name,
				label: (
					<span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
						<IconPackScope instanceId={instanceId} modPackId={modPackId}>
							<PlanetIcon name={name} size={20} />
						</IconPackScope>
						<span>{name}</span>
					</span>
				),
			}));
	}, [metadata, navigable, instanceId, modPackId]);
}
