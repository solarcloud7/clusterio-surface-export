// zip-read — read a ZIP archive with the libraries a Clusterio 2.1 image already carries
// requires: a `load` function that resolves `fflate` and `node:zlib` (Node 22.2 or newer for zlib.crc32); archives
//           below 4 GiB without ZIP64 records
// produces: readZip(buffer, load) — a Map of file name to Buffer for every file entry, after each entry's bytes
//           matched the CRC-32 its central directory record carries; asArchive(entries) — the two members the
//           gateway and artifact verifiers read (files, file(name).async()); READ_ZIP_SOURCE — readZip's source for
//           `node -e` snippets run inside a container
// does not: verify signatures or sizes beyond what decompression checks, read encrypted or ZIP64 archives, or
//           write archives
"use strict";

function readZip(buffer, load) {
	const { unzipSync } = load("fflate"), { crc32 } = load("node:zlib");
	const files = unzipSync(buffer);
	let end = buffer.length - 22;
	while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end--;
	if (end < 0) throw new Error("ZIP end-of-directory record missing");
	const count = buffer.readUInt16LE(end + 10);
	const entries = new Map();
	let at = buffer.readUInt32LE(end + 16);
	for (let index = 0; index < count; index++) {
		if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50) throw new Error("ZIP directory entry malformed");
		const nameLength = buffer.readUInt16LE(at + 28);
		const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
		if (!name.endsWith("/")) {
			if (!Object.hasOwn(files, name)) throw new Error("ZIP entry " + name + " was not extracted");
			if (crc32(files[name]) !== buffer.readUInt32LE(at + 16)) throw new Error("ZIP entry " + name + " failed its CRC-32 check");
			entries.set(name, Buffer.from(files[name]));
		}
		at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
	}
	return entries;
}

function asArchive(entries) {
	return {
		files: Object.fromEntries([...entries.keys()].map(name => [name, {}])),
		file: name => ({ async: async () => entries.get(name).toString("utf8") }),
	};
}

module.exports = { readZip, asArchive, READ_ZIP_SOURCE: readZip.toString() };
