import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand, projectInspection, STAGE_BUFFER_BYTES } from "../../tools/shared/command-evidence.mjs";

test("command evidence retains both streams, redacts secrets before truncation, and omits argv", t => {
	const directory = mkdtempSync(join(tmpdir(), "evidence-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = join(directory, "commands.jsonl");
	const result = runCommand(process.execPath, ["-e", "console.log('token=supersecret'); console.error('warning');"],
		{ label: "fixture", evidenceFile: file, tailChars: 64 });
	assert.match(result.stdout, /supersecret/, "callers still receive the unmodified data");
	const record = JSON.parse(readFileSync(file));
	assert.equal(record.stderr, "warning\n"); assert.match(record.stdout, /REDACTED/);
	assert.ok(!JSON.stringify(record).includes("supersecret")); assert.ok(!("args" in record));
	assert.ok(record.elapsedMs >= 0);
});
test("failed, timed out and oversized commands cannot look like successful complete captures", () => {
	assert.throws(() => runCommand(process.execPath, ["-e", "console.error('failed'); process.exit(7)"]), /failed \(7\)/);
	assert.throws(() => runCommand(process.execPath, ["-e", "setTimeout(()=>{},10000)"], {timeout:100}), error => error.evidence.captureIncomplete);
	assert.throws(() => runCommand(process.execPath, ["-e", "console.log('x'.repeat(100000))"], {maxBuffer:1024}), error => error.evidence.captureIncomplete);
});
test("Docker inspection evidence excludes arbitrary environment and command fields", () => {
	const raw = JSON.stringify([{ Id: "a".repeat(64), Image: "sha256:" + "b".repeat(64), State: { Running: true, ExitCode: 0 },
		Config: { Env: ["SECRET_EXAMPLE=hunter2"], Cmd: ["another-secret"] }, Mounts: [{ Source: "private-path" }] }]);
	for (const args of [["inspect", "x"], ["container", "inspect", "x"], ["image", "inspect", "x"]]) {
		const evidence = projectInspection("docker", args, raw, "hunter2");
		assert.ok(!/hunter2|another-secret|private-path/.test(JSON.stringify(evidence)));
		assert.equal(JSON.parse(evidence.stdout)[0].running, true);
	}
	assert.ok(!projectInspection("docker", ["inspect", "x", "--format", "env"], '["SECRET_EXAMPLE=hunter2"]', "").stdout.includes("hunter2"));
});

test("redacted JSON preserves escaped text, arrays and non-secret field types", () => {
	const value = { message: 'cannot open "file" at C:\\path', n: 3, ok: true, nested: [{ password: { value: "secret" } }], token: 123 };
	const result = runCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify(" + JSON.stringify(value) + "))"]);
	assert.deepEqual(JSON.parse(result.record.stdout), { ...value, nested: [{ password: "[REDACTED]" }], token: "[REDACTED]" });
});

test("verbose successful stages fit their explicit buffer while evidence stays bounded", () => {
	const result = runCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(2*1024*1024))"], { maxBuffer: STAGE_BUFFER_BYTES });
	assert.equal(result.stdout.length, 2 * 1024 * 1024);
	assert.equal(result.record.status, 0); assert.equal(result.record.stdoutTruncated, true);
	assert.equal(result.record.captureIncomplete, false);
});

test("repeated polling discards old evidence explicitly and retains the latest failure", t => {
	const dir = mkdtempSync(join(tmpdir(), "evidence-bounded-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "commands.jsonl"), options = { evidenceFile: file, maxEvidenceBytes: 16384 };
	for (let i = 0; i < 40; i++) runCommand(process.execPath, ["-e", "console.log('x'.repeat(2000))"], options);
	assert.throws(() => runCommand(process.execPath, ["-e", "console.error('last failure');process.exit(7)"], options));
	const raw = readFileSync(file), lines = raw.toString().trim().split("\n").map(JSON.parse);
	assert.ok(raw.length <= 16384); assert.equal(lines[0].type, "retention");
	assert.ok(lines[0].droppedRecords > 0);
	assert.equal(lines[0].droppedRecords + lines.length - 1, 41);
	assert.equal(lines.at(-1).status, 7); assert.match(lines.at(-1).stderr, /last failure/);
});

