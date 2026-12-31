import type { MigrationContext } from "@clusterio/lib";

// Clusterio records the current plugin version after migrating the stored fields.
// Older releases serialized the default 2 even when the operator never chose it.
// Canary builds (0.0.1-canary.<N> and historical X.Y.Z-canary.<N>) all post-date 0.13.0-beta.6.
const CANARY_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-canary\.[1-9]\d*$/;
const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/;

export default function register({ hooks, plugin }: MigrationContext) {
	hooks.controllerConfig.attach(plugin.name, fields => {
		const version = fields["surface_export.version"];
		if (typeof version === "string" && CANARY_VERSION.test(version)) return fields;
		const parts = typeof version === "string" && RELEASE_VERSION.exec(version);
		const legacy = !parts || (Number(parts[1]) === 0 && (Number(parts[2]) < 13 ||
			(Number(parts[2]) === 13 && Number(parts[3]) === 0 &&
				(parts[4] === "alpha" || (parts[4] === "beta" && Number(parts[5]) < 6)))));
		return legacy ? { ...fields, "surface_export.max_inflight_transfers_per_instance": 1 } : fields;
	});
}
