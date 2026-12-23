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

export type LinkEdits = ReadonlyMap<string, boolean>;

export function parseLinkKeys(keys: readonly string[]): GatewayLinkPair[] {
	return keys.map(parseLinkKey).filter((pair): pair is GatewayLinkPair => pair !== null);
}

export function stageLinkEdits(edits: LinkEdits, pairs: ReadonlyArray<readonly [number, number]>, linked: boolean): Map<string, boolean> {
	const next = new Map(edits);
	for (const [a, b] of pairs) {
		if (a !== b) next.set(linkKey(a, b), linked);
	}
	return next;
}

export function appliedLinkKeys(savedKeys: readonly string[], edits: LinkEdits): string[] {
	const keys = new Set(savedKeys);
	for (const [key, linked] of edits) {
		if (linked) keys.add(key);
		else keys.delete(key);
	}
	return [...keys].sort();
}

export function pendingLinkChanges(savedKeys: readonly string[], edits: LinkEdits) {
	return {
		link: parseLinkKeys([...edits].filter(([key, linked]) => linked && !savedKeys.includes(key)).map(([key]) => key)),
		unlink: parseLinkKeys([...edits].filter(([key, linked]) => !linked && savedKeys.includes(key)).map(([key]) => key)),
	};
}
