#!/usr/bin/env node
// requires: Node 24 and a checkout. The default mode also inspects the local Docker cluster.
// produces: human or JSON diagnostics, exit 1 for failures. Warnings identify missing development build evidence.
// does not: install, rebuild, connect to remote profiles, change settings, or start or stop servers.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { checkEnginePins } from "../shared/engine-pins.mjs";
import { REPO_ROOT, seededInstances } from "../shared/seeded-instances.mjs";
import { redactDiagnostic } from "../shared/diagnostics.mjs";
import { PLUGIN_DIR, probeLoadedBuilds } from "../clusterio/loaded-build.mjs";
import { loadGalleryManifest, validateGalleryManifest } from "../../tests/lab-gallery/manifest.mjs";

const command = (file, args) => execFileSync(file, args, { encoding: "utf8", cwd: REPO_ROOT,
	timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }).trim();
const json = file => JSON.parse(readFileSync(join(REPO_ROOT, file), "utf8"));

export function checkFixtures(manifest, engine, root = REPO_ROOT) {
	validateGalleryManifest(manifest);
	if (manifest.engineVersion !== engine) throw new Error("Gallery targets " + manifest.engineVersion + ", expected " + engine);
	for (const role of ["source", "destination"]) {
		const { artifact, sha256 } = manifest.saves[role];
		const digest = createHash("sha256").update(readFileSync(join(root, artifact))).digest("hex");
		if (digest.toUpperCase() !== sha256) throw new Error("Wrong " + role + " fixture: " + artifact);
	}
	return "Both Gallery saves match the manifest";
}

export function checkInstances(instances, names, version) {
	if (!names.length || instances.length !== names.length || names.some(name =>
		instances.filter(row => row.name === name).length !== 1)) throw new Error("Expected running servers " + names.join(", "));
	const failed = instances.filter(i => i.status !== "running" || !i.version || i.version !== version || i.verdict === "MISMATCH");
	if (failed.length) throw new Error(failed.map(i => i.name + " " + i.status + " " + (i.version ?? "unknown") + ", expected " + version + ", " + i.detail).join(", "));
	return instances.every(i => i.verdict === "MATCH") ? "pass" : "warn";
}

export async function diagnose({ offline = false, run = command, probe = probeLoadedBuilds } = {}) {
	const checks = [];
	const record = async (name, read) => {
		try {
			const result = await read();
			checks.push({ name, status: "pass", ...(typeof result === "string" ? { detail: result } : result) });
		} catch (error) {
			checks.push({ name, status: "fail", detail: redactDiagnostic(error.message).split("\n")[0] });
		}
	};
	await record("Node", () => {
		if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Use Node 24");
		return process.version;
	});
	await record("Git", () => run("git", ["--version"]));
	await record("PowerShell", () => run("pwsh", ["-NoProfile", "-Command",
		"if ($PSVersionTable.PSVersion -lt [version]'7.3') { throw 'PowerShell 7.3 required' }; $PSVersionTable.PSVersion.ToString()"]));
	await record("Compose", () => {
		const version = run("docker", ["compose", "version", "--short"]);
		const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
		if (!(major > 2 || major === 2 && minor >= 24)) throw new Error("Docker Compose 2.24+ required");
		return version;
	});
	await record("Repository dependencies", () => {
		const lock = json("package-lock.json").packages;
		const names = Object.keys(json("package.json").devDependencies);
		for (const name of names) {
			const dir = "node_modules/" + name;
			if (json(dir + "/package.json").version !== lock[dir]?.version) throw new Error("Run npm ci to restore " + name);
		}
		return names.join(", ");
	});
	let engine;
	await record("Engine pins", () => {
		const { pin, problems } = checkEnginePins();
		engine = pin;
		if (problems.length) throw new Error(problems.join(", "));
		return pin;
	});
	await record("Fixtures", () => checkFixtures(loadGalleryManifest(new URL("../../", import.meta.url)), engine));
	await record("Development build", () => {
		const result = JSON.parse(run(process.execPath, [PLUGIN_DIR + "/scripts/prepare-build.mjs", "--decide"]));
		return { status: result.build ? "warn" : "pass", detail: result.why };
	});
	if (!offline) {
		const seeds = seededInstances();
		await record("Container health", () => {
			const names = ["surface-export-controller", ...new Set(seeds.map(s => s.container))];
			const states = run("docker", ["inspect", "--format", "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", ...names]).split(/\r?\n/);
			if (states.length !== names.length || states.some(s => s !== "running healthy")) {
				throw new Error(names.map((n, i) => n + " " + (states[i] ?? "missing")).join(", "));
			}
			return names.join(", ");
		});
		await record("Loaded modules", async () => {
			const { instances, expected } = await probe("dev");
			const status = checkInstances(instances, seeds.map(s => s.instance), json(PLUGIN_DIR + "/package.json").version);
			const checkout = expected?.checkout;
			const here = checkout && relative(REPO_ROOT, checkout) === "";
			return { status: here ? status : "warn", detail: "Compared against " + (checkout || "unknown checkout") +
				(here ? ". " : " (unverified for this checkout). ") + instances.map(i => i.name + " " + i.version + " " +
				(i.buildId ?? "unstamped") + " (" + redactDiagnostic(i.detail) + ")").join(", ") };
		});
	}
	return { offline, ok: !checks.some(c => c.status === "fail"), checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values } = parseArgs({ options: { offline: { type: "boolean" }, json: { type: "boolean" } } });
	const report = await diagnose(values);
	if (values.json) console.log(JSON.stringify(report, null, 2));
	else for (const c of report.checks) console.log(c.status.toUpperCase(), c.name, "—", c.detail);
	if (!report.ok) process.exitCode = 1;
}
