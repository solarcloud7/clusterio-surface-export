import assert from "node:assert/strict";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Only called on the private staged module of the distinct-tag reference pair.
// Anchor each observation to one actual execution site.
export function traceSites(module, name) {
	const probeFile = name + "-trace.lua";
	copyFileSync(new URL(probeFile, import.meta.url), join(module, probeFile));
	return function instrument(file, insertions) {
		const path = join(module, file + ".lua");
		let source = readFileSync(path, "utf8");
		for (const [marker, probe, before] of insertions) {
			assert.equal(source.split(marker).length, 2, file + " requires a unique trace site at " + marker);
			source = source.replace(marker, () => before ? probe + "\n" + marker : marker + "\n" + probe);
		}
		writeFileSync(path, `local ${name}Trace = require("modules/surface_export/${name}-trace")\n` + source);
	};
}

export function stageSpeakerTrace(module) {
	const instrument = traceSites(module, "speaker");
	instrument("export_scanners/entity-scanner", [
		["  local specific_data = EntityHandlers.handle_entity(entity, category)",
			'  speakerTrace.entity("before_handler", entity, entity_data, {category=category})', true],
		["  local circuit_connections = ConnectionScanner.extract_circuit_connections(entity)",
			'  speakerTrace.entity("after_handler", entity, entity_data)', true],
	]);
	instrument("export_scanners/connection-scanner", [
		["  local cb = entity.get_control_behavior()",
			'  speakerTrace.entity("control_lookup", entity, nil, {found=cb ~= nil})'],
	]);
	instrument("core/export-pipeline", [
		["local entity_data = EntityScanner.serialize_entity(entity)",
			'    speakerTrace.entity("scanner_return", entity, entity_data, {job=job.job_id})'],
		["job.completion_stage = \"serialize\"",
			'  speakerTrace.payload("before_encoding", job.export_data, job.job_id, {census=job.census_verdict.ok})'],
		["local json_string = job.completion_json",
			'  speakerTrace.payload("encoded_document", json_string, job.job_id, {sectioned=job.compressed_sections ~= nil})'],
	]);
	instrument("validators/entity-flags", [
		["  if not fields and not chest and not ghost and not tagged and not speaker then return end",
			'  speakerTrace.entity(capture and "source_flags" or "destination_flags", entity, record, ' +
			'{has_fields=fields ~= nil, chest=chest, ghost=ghost, tagged=tagged, speaker=speaker, measured=readings[key] ~= nil})', true],
	]);
	instrument("core/import-pipeline", [
		['Timing.start(job_id, "compatibility_checks")',
			'  speakerTrace.payload("decoded_payload", platform_data, job_id)', true],
	]);
	instrument("core/deserializer", [
		["function Deserializer.restore_entity_state(entity, entity_data)",
			'  speakerTrace.entity("before_restore", entity, entity_data)'],
		["  apply_simple_restore_rules(entity, data)",
			'  speakerTrace.entity("after_entity_rules", entity, entity_data)'],
		["function Deserializer.restore_control_behavior(entity, entity_data)",
			'  speakerTrace.entity("control_restore", entity, entity_data)'],
	]);
	instrument("core/import-completion", [
		["if injected_item_loss then result.injectedItemLoss",
			'    speakerTrace.validation("aggregate_validation", job, cargo_expectations, success, result)', true],
		["if not detail then detail, unknown = ConstructionRequests.check(job) end",
			'    speakerTrace.surface("entity_checks", job.target_surface, {passed=detail == nil, detail=detail, unknown=unknown})'],
		['PhaseProfiler.stop(job.job_id, "validation")',
			'    speakerTrace.validation("validation_verdict", job, cargo_expectations, success, result)'],
		["result.destinationHeld = true",
			'    speakerTrace.surface("destination_held", job.target_surface, {transfer=job.transfer_id, success=result.success})'],
	]);
	instrument("core/destination-hold", [
		['if not platform.hidden then return false, "Destination hold visibility changed" end',
			'  speakerTrace.surface("hold_verified", platform.surface, {transfer=transfer_id, hidden=platform.hidden})'],
		["local arrivals = record_arrivals(transfer_id, hold, passengers)",
			'  speakerTrace.surface("go_live", platform.surface, {transfer=transfer_id})'],
	]);
	instrument("interfaces/remote/delete-platform-for-transfer", [
		["  local ok, deleted = pcall(function() return GameUtils.delete_platform(platform) end)",
			'  speakerTrace.surface("before_delete", platform.surface, {job=expected_job_id, uid=expected_uid, ' +
			'committed=SurfaceLock.source_lock_is_committed(lock)})', true],
	]);
}
