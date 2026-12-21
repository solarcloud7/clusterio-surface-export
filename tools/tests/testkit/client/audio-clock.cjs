// Associate in-game trigger edges with the cursor of this client's SDL disk output.
const fs = require("node:fs");
const log = "/work/user/script-output/steps.jsonl";
let seen = 0;
setInterval(() => {
	if (!fs.existsSync(log) || !fs.existsSync("/work/sdlaudio.raw")) return;
	let lines;
	try { lines = fs.readFileSync(log, "utf8").split("\n"); }
	catch (error) {
		// A concurrent Factorio append on a Windows bind mount may briefly
		// return ENODATA. Retry the read without advancing the event cursor.
		if (["ENODATA", "ENOENT", "EAGAIN", "EBUSY"].includes(error.code)) return;
		throw error;
	}
	if (seen >= lines.length - 1) return;
	const bytes = fs.statSync("/work/sdlaudio.raw").size;
	for (; seen < lines.length - 1; ++seen) {
		fs.appendFileSync("/work/edges.jsonl", JSON.stringify({ bytes, ...JSON.parse(lines[seen]) }) + "\n");
	}
}, 15);
