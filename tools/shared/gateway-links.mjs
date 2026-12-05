// requires: a clusterioctl runner for the cluster whose controller stores the Gateway links
// produces: the stored links as instance-id pairs, and a refusal naming both servers when two are not linked
// does not: create or remove links, consider coloured portals, or prove the controller will admit a transfer
export class NotLinkedError extends Error {
	constructor(message) {
		super(message);
		this.name = "NotLinkedError";
	}
}

export function parseGatewayLinks(output) {
	const line = String(output ?? "").trim().split(/\r?\n/).at(-1);
	let listing;
	try {
		listing = JSON.parse(line);
	} catch (error) {
		throw new Error(`the gateways listing is not JSON: ${error.message}`);
	}
	if (typeof listing?.linkError === "string") {
		throw new NotLinkedError(`the controller cannot read its Gateway links, so no server reaches another through its Gateway: ${listing.linkError}`);
	}
	if (!Array.isArray(listing?.links)) throw new Error("the gateways listing carries no links; the controller predates Gateway links");
	return listing.links;
}

export function areLinked(links, a, b) {
	return a !== b && links.some(pair => (pair[0] === a && pair[1] === b) || (pair[0] === b && pair[1] === a));
}

export async function assertLinked(ctl, a, b) {
	const links = parseGatewayLinks(await ctl("surface-export", "gateways"));
	if (!areLinked(links, a, b)) {
		throw new NotLinkedError(`instance ${a} and instance ${b} are not linked; link them on the Gateways page or with `
			+ `"surface-export set-gateway-links link ${a} ${b}"`);
	}
	return links;
}
