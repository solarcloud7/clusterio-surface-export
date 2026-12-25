import type { MigrationContext } from "@clusterio/lib";

// Clusterio records the current plugin version after migrating the stored fields.
// Older releases serialized the default 2 even when the operator never chose it.
export default function register({ hooks, plugin }: MigrationContext) {
	hooks.controllerConfig.attach(plugin.name, fields => {
		const version = fields["surface_export.version"];
		const parts = typeof version === "string" && /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/.exec(version);
		const legacy = !parts || (Number(parts[1]) === 0 && (Number(parts[2]) < 13 ||
			(Number(parts[2]) === 13 && Number(parts[3]) === 0 &&
				(parts[4] === "alpha" || (parts[4] === "beta" && Number(parts[5]) < 6)))));
		return legacy ? { ...fields, "surface_export.max_inflight_transfers_per_instance": 1 } : fields;
	});
}
