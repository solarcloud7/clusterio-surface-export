// requires: a local copy of the transaction-log store: a JSON array of transfer objects, or an object whose transactionLogs is that array (a leading UTF-8 byte order mark is ignored)
// produces: the store's transfers as an array; an Error naming the file when it is not JSON, has neither shape, or holds an entry that is not an object
// does not: read the cluster, check the transfers' own fields, or read a store of another shape as empty
import { readFileSync } from "node:fs";

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function readTransactionStore(file, { read = readFileSync } = {}) {
	let raw;
	try { raw = JSON.parse(String(read(file, "utf8")).replace(/^﻿/, "")); }
	catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		throw new Error(`${file} is not valid JSON: ${error.message}`);
	}
	const entries = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.transactionLogs) ? raw.transactionLogs : null;
	if (entries === null || !entries.every(isRecord)) {
		throw new Error(`${file} is neither a JSON array of transfers nor an object with a transactionLogs array`);
	}
	return entries;
}
