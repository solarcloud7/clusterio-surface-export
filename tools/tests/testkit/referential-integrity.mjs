import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sourceFiles } from "../../shared/verification-evidence.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function checkOwningRunners(manifest, findings, files) {
	for (const fixture of manifest.fixtures) {
		if (typeof fixture.owningRunner !== "string") continue;
		if (!files.has(fixture.owningRunner)) {
			findings.push({
				check: "owningRunner", subject: fixture.id,
				detail: `names "${fixture.owningRunner}", which does not exist`,
			});
		}
	}
}

function checkDocTestDirRefs(root, findings, files) {
	const live = new Set();
	for (const file of files) {
		const suite = /^tests\/integration\/([^/]+)\//.exec(file);
		if (suite) live.add(suite[1]);
	}
	for (const file of files) {
		if (!file.endsWith(".md")) continue;
		const text = readFileSync(join(root, file), "utf8");
		for (const m of text.matchAll(/tests\/integration\/([a-z0-9][a-z0-9-]*)/gi)) {
			const name = m[1];
			if (live.has(name) || files.has(`tests/integration/${name}.md`)) continue;
			findings.push({
				check: "docTestDirRef", subject: file,
				detail: `references tests/integration/${name}, which does not exist`,
			});
		}
	}
}

function checkGitattributesPaths(root, findings, files) {
	const file = join(root, ".gitattributes");
	if (!files.has(".gitattributes")) return;
	const basenames = new Set([...files].map(f => f.split("/").at(-1)));
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const pattern = trimmed.split(/\s+/)[0];
		if (/[*?[\]]/.test(pattern)) continue;
		const exists = pattern.includes("/")
			? files.has(pattern.replace(/^\//, ""))
			: basenames.has(pattern);
		if (!exists) {
			findings.push({
				check: "gitattributesPath", subject: ".gitattributes",
				detail: `rule for "${pattern}", which matches no file in the repository`,
			});
		}
	}
}

function checkLifecycleReadKinds(root, manifest, findings) {
	const manifestMjs = readFileSync(join(root, "tests", "lab-gallery", "manifest.mjs"), "utf8");
	const block = manifestMjs.match(/PHYSICAL_READS\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
	if (!block) {
		findings.push({ check: "readKind", subject: "manifest.mjs", detail: "could not locate PHYSICAL_READS" });
		return;
	}
	const registered = new Set([...block[1].matchAll(/"([^"]+)"/g)].map(m => m[1]));
	for (const fixture of manifest.fixtures) {
		for (const check of fixture.lifecycle?.verify || []) {
			if (check.check !== "physical_read" || !check.read) continue;
			if (!registered.has(check.read)) {
				findings.push({
					check: "readKind", subject: fixture.id,
					detail: `uses physical_read "${check.read}", absent from PHYSICAL_READS`,
				});
			}
		}
	}
}

export function referentialIntegrityStatic({ root = REPO_ROOT } = {}) {
	const findings = [];
	const manifest = JSON.parse(readFileSync(join(root, "tests", "lab-gallery", "manifest.json"), "utf8"));
	// Use the same sources as verification. Generated reports and transient locks are outside this check.
	const files = new Set(sourceFiles(root).filter(f => statSync(join(root, f), { throwIfNoEntry: false })?.isFile()));
	checkOwningRunners(manifest, findings, files);
	checkDocTestDirRefs(root, findings, files);
	checkGitattributesPaths(root, findings, files);
	checkLifecycleReadKinds(root, manifest, findings);
	return {
		ok: findings.length === 0,
		findings,
		checked: ["owningRunner", "docTestDirRef", "gitattributesPath", "readKind"],
	};
}

export function referentialIntegrityAnchors(inspector, { root = REPO_ROOT, platformName } = {}) {
	const manifest = JSON.parse(readFileSync(join(root, "tests", "lab-gallery", "manifest.json"), "utf8"));
	const observed = inspector.summary().platform;
	const target = platformName ?? observed;
	if (!target || observed !== target) {
		return { ok: false, checkedAnchors: 0, findings: [
			{ check: "platform", subject: target ?? "unknown", detail: "Cannot confirm the payload belongs to this platform" },
		] };
	}
	const findings = [];
	let checkedAnchors = 0;
	for (const fixture of manifest.fixtures) {
		if (fixture.platformName !== target) continue;
		for (const anchor of fixture.anchors || []) {
			checkedAnchors++;
			const hit = inspector.resolveAnchor(anchor);
			if (!hit.ok) {
				findings.push({
					check: "anchor", subject: fixture.id,
					detail: `anchor ${anchor.entity} @ (${anchor.x},${anchor.y}) did not resolve (${hit.reason}` +
						`${hit.delta != null ? `, nearest delta ${hit.delta}` : ""})`,
				});
			}
		}
	}
	if (!checkedAnchors) findings.push({ check: "anchor", subject: target, detail: "No anchors to check on this platform" });
	return { ok: findings.length === 0, findings, checkedAnchors };
}

export function formatFindings(result) {
	if (result.ok) return "referential integrity: OK";
	return `referential integrity: ${result.findings.length} finding(s)\n` +
		result.findings.map(f => `  [${f.check}] ${f.subject}: ${f.detail}`).join("\n");
}
