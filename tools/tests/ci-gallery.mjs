// requires: a GitHub-hosted runner with Docker and the plugin already built; the name of one Gallery check
// produces: the result and evidence of that check in a new ci-artifacts/verify-* directory
// does not: build the plugin, or run the other checks, which CI gives their own machines
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../shared/seeded-instances.mjs";
import { sourceIdentity } from "../shared/verification-evidence.mjs";
import { executePlan, galleryChecks, referencePair } from "./verify.mjs";
import { gallery } from "./disposable-gallery.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
	throw new Error("This does not build the plugin, so an old build could pass. Use npm run gallery locally.");
}
const [name] = process.argv.slice(2);
if (!galleryChecks.includes(name)) throw new Error("Name one of " + galleryChecks.join(", "));
const artifacts = join(REPO_ROOT, "ci-artifacts");
mkdirSync(artifacts, { recursive: true });
const dir = mkdtempSync(join(artifacts, "verify-"));
const dist = join(REPO_ROOT, "docker/seed-data/external_plugins/surface_export/dist");
await executePlan(dir, sourceIdentity(REPO_ROOT), [name], {
	gallery: () => gallery(dir, false, dist),
	negative: () => gallery(dir, true, dist),
	reference: () => referencePair(dir, dist),
});
