export type GatewayLinkPair = [number, number];

export function linkPair(a: number, b: number): GatewayLinkPair {
	return a < b ? [a, b] : [b, a];
}

export function linkKey(a: number, b: number): string {
	return linkPair(a, b).join("|");
}

export function parseLinkKey(key: string): GatewayLinkPair | null {
	const [a, b, extra] = key.split("|").map(Number);
	return extra === undefined && Number.isSafeInteger(a) && Number.isSafeInteger(b) && a < b ? [a, b] : null;
}

export function mayReach(links: readonly GatewayLinkPair[], sourceInstanceId: number, targetInstanceId: number): boolean {
	return sourceInstanceId !== targetInstanceId
		&& links.some(([a, b]) => (a === sourceInstanceId && b === targetInstanceId) || (a === targetInstanceId && b === sourceInstanceId));
}
