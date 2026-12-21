// CI has already provisioned and linked its own pair. Never point this runner at development.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../shared/seeded-instances.mjs";
import { sourceIdentity } from "../shared/verification-evidence.mjs";
import { executePlan, galleryChecks, referencePair } from "./verify.mjs";
import { gallery } from "./disposable-gallery.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
	throw new Error("The integration runner replaces both worlds. Use npm run gallery locally.");
}
const artifacts = join(REPO_ROOT, "ci-artifacts");
mkdirSync(artifacts, { recursive: true });
const dir = mkdtempSync(join(artifacts, "verify-"));
const dist = join(REPO_ROOT, "docker/seed-data/external_plugins/surface_export/dist");
await executePlan(dir, sourceIdentity(REPO_ROOT), galleryChecks, {
	gallery: () => execFileSync(process.execPath, ["tools/tests/run-integration-tests.mjs", "--only", "^gallery-suite$"], {
		cwd: REPO_ROOT, stdio: "inherit", env: { ...process.env, SX_GALLERY_EVIDENCE: join(dir, "properties.json") },
	}),
	// The private pair stages the same built plugin as the hosted control.
	negative: () => gallery(dir, true, dist),
	reference: () => referencePair(dir, dist),
});
