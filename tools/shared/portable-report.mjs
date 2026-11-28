// portable-report — serialize a harness report without the path of the checkout that produced it
// requires: a JSON-serializable report; the checkout root (default: this repository)
// produces: reportJson(report) — the report as indented JSON in which every form of the checkout root (file URL,
//           forward-slash path, native path, and the native path as JSON escapes it) reads "<checkout>";
//           withoutCheckoutPath(text) for text that is already serialized; MACHINE_PATH, the pattern a
//           home-directory path matches
// does not: remove other machine detail (host names, container ids, user names outside a path), rewrite files that
//           are already on disk, or change paths outside the checkout
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]+$/, "");
const escapePattern = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const MACHINE_PATH = /[A-Za-z]:(?:\\{1,4}|\/+)Users(?:\\{1,4}|\/+)[^\\/"'\s<>]+|\/(?:home|Users)\/(?!clusterio\/)[A-Za-z][\w.-]*\//;

export function withoutCheckoutPath(text, root = ROOT) {
	const native = root.replace(/[\\/]+$/, "");
	const forward = native.replaceAll("\\", "/");
	const forms = [
		pathToFileURL(native).href.replace(/\/+$/, ""),
		`file:///${forward.replace(/^\/+/, "")}`,
		native.replaceAll("\\", "\\\\\\\\"),
		native.replaceAll("\\", "\\\\"),
		forward,
		native,
	];
	let result = String(text);
	for (const form of [...new Set(forms)].sort((a, b) => b.length - a.length)) {
		result = result.replace(new RegExp(escapePattern(form), "gi"), "<checkout>");
	}
	return result;
}

export function reportJson(report, space = 2, root = ROOT) {
	return withoutCheckoutPath(JSON.stringify(report, null, space), root);
}
