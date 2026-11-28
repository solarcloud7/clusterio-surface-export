import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { crc32, deflateRawSync } from "node:zlib";
import zipRead from "../../tools/shared/zip-read.cjs";

const { readZip, asArchive, READ_ZIP_SOURCE } = zipRead;
const require = createRequire(import.meta.url);

function archive(files, { corrupt } = {}) {
	const locals = [], directory = [];
	let offset = 0;
	for (const [name, text] of Object.entries(files)) {
		const data = Buffer.from(text), packed = deflateRawSync(data), label = Buffer.from(name);
		const sum = corrupt === name ? (crc32(data) ^ 1) >>> 0 : crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
		local.writeUInt32LE(sum, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(label.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
		central.writeUInt32LE(sum, 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(label.length, 28); central.writeUInt32LE(offset, 42);
		locals.push(local, label, packed); directory.push(central, label);
		offset += 30 + label.length + packed.length;
	}
	const directoryBytes = Buffer.concat(directory), end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
	end.writeUInt32LE(directoryBytes.length, 12); end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directoryBytes, end]);
}

const inflate = { unzipSync: buffer => {
	const files = {};
	let end = buffer.length - 22;
	const count = buffer.readUInt16LE(end + 10);
	let at = buffer.readUInt32LE(end + 16);
	for (let index = 0; index < count; index++) {
		const nameLength = buffer.readUInt16LE(at + 28), local = buffer.readUInt32LE(at + 42), size = buffer.readUInt32LE(at + 20);
		const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
		const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
		files[name] = require("node:zlib").inflateRawSync(buffer.subarray(start, start + size));
		at += 46 + nameLength;
	}
	return files;
} };
const load = name => name === "fflate" ? inflate : require(name);

test("every file entry is returned after its CRC-32 matched the directory record", async () => {
	const entries = readZip(archive({ "mod_1.0.0/info.json": '{"name":"mod"}', "mod_1.0.0/data.lua": "data:extend({})" }), load);
	assert.deepEqual([...entries.keys()], ["mod_1.0.0/info.json", "mod_1.0.0/data.lua"]);
	const view = asArchive(entries);
	assert.deepEqual(Object.keys(view.files), ["mod_1.0.0/info.json", "mod_1.0.0/data.lua"]);
	assert.equal(await view.file("mod_1.0.0/info.json").async("string"), '{"name":"mod"}');
});

test("a wrong CRC-32, a missing directory and an entry that was not extracted are refused", () => {
	assert.throws(() => readZip(archive({ "a.txt": "one", "b.txt": "two" }, { corrupt: "b.txt" }), load), /ZIP entry b\.txt failed its CRC-32 check/);
	assert.throws(() => readZip(Buffer.from("incomplete"), name => name === "fflate" ? { unzipSync: () => ({}) } : require(name)), /end-of-directory record missing/);
	assert.throws(() => readZip(archive({ "a.txt": "one" }), name => name === "fflate" ? { unzipSync: () => ({}) } : require(name)), /ZIP entry a\.txt was not extracted/);
});

test("the source form runs as a container snippet with only require in scope", () => {
	const run = new Function("require", "buffer", `${READ_ZIP_SOURCE}; return [...readZip(buffer, require).keys()];`);
	assert.deepEqual(run(load, archive({ "probe.txt": "checkpoint content" })), ["probe.txt"]);
});

test("the file works as a node -e prelude: a valid archive is renamed, a corrupt one exits 1 and stays", async t => {
	const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { spawnSync } = await import("node:child_process");
	const directory = mkdtempSync(join(tmpdir(), "zip-read-prelude-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	mkdirSync(join(directory, "node_modules", "fflate"), { recursive: true });
	writeFileSync(join(directory, "node_modules", "fflate", "index.js"), `exports.unzipSync = ${inflate.unzipSync.toString().replace('require("node:zlib")', 'require("node:zlib")')};`);
	const prelude = readFileSync(new URL("../../tools/shared/zip-read.cjs", import.meta.url), "utf8");
	const script = `${prelude}\nconst fs=require("fs");try{readZip(fs.readFileSync(process.argv[1]),require);fs.renameSync(process.argv[1],process.argv[2]);}`
		+ "catch(error){console.error(error.message);process.exitCode=1;}";
	for (const [name, bytes, status] of [
		["valid", archive({ "level.dat0": "world bytes" }), 0],
		["corrupt", archive({ "level.dat0": "world bytes" }, { corrupt: "level.dat0" }), 1],
		["partial", Buffer.from("incomplete"), 1],
	]) {
		const source = join(directory, `${name}.zip`), target = join(directory, `${name}-accepted.zip`);
		writeFileSync(source, bytes);
		const result = spawnSync(process.execPath, ["-e", script, source, target], { cwd: directory, encoding: "utf8" });
		assert.equal(result.status, status, `${name}: ${result.stderr}`);
		assert.equal(existsSync(target), status === 0, name);
		assert.equal(existsSync(source), status !== 0, name);
	}
});
