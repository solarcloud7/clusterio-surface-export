// requires: a local copy of the transaction-log store: a JSON array of transfers, or an object whose transactionLogs is that array
// produces: the store's transfers as an array; an Error naming the file when it is not JSON or has neither shape
// does not: read the cluster, check the transfers' own fields, or read a store of another shape as empty
import { readFileSync } from "node:fs";

export function readTransactionStore(file, { read = readFileSync } = {}) {
	let raw;
	try { raw = JSON.parse(read(file, "utf8")); }
	catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		throw new Error(`${file} is not valid JSON: ${error.message}`);
	}
	if (Array.isArray(raw)) return raw;
	if (raw && typeof raw === "object" && Array.isArray(raw.transactionLogs)) return raw.transactionLogs;
	throw new Error(`${file} is neither a JSON array of transfers nor an object with a transactionLogs array`);
}
