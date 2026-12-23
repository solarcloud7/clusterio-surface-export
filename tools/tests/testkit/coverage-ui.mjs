// Loopback dashboard. Only an explicit save in the editor changes the decision ledger.
import { createHash } from "node:crypto";
import http from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadIndex } from "./api-oracle.mjs";
import { galleryEvidence } from "./property-evidence.mjs";
import { transferEvidence } from "./transfer-evidence.mjs";
import {
	applyDecisions, contractClasses, coverageOffline,
	loadTriage, writeTriageFile,
} from "./coverage.mjs";

function formatType(t) {
	if (t == null) return null;
	if (typeof t === "string") return t;
	switch (t.complex_type) {
		case "array": return `array[${formatType(t.value)}]`;
		case "dictionary": return `dictionary[${formatType(t.key)} → ${formatType(t.value)}]`;
		case "union": return t.options.map(formatType).join(" | ");
		case "literal": return JSON.stringify(t.value);
		case "type": return formatType(t.value);
		case "LuaLazyLoadedValue": return `LuaLazyLoadedValue[${formatType(t.value)}]`;
		case "table": case "tuple": return t.complex_type;
		default: return t.complex_type || "?";
	}
}

function plainText(description) {
	return String(description || "")
		.replace(/\[([^\]]+)\]\((?:runtime|prototype):[^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
}

async function loadRichDocs(pin) {
	const cachePath = path.join(os.tmpdir(), `factorio-runtime-api-${pin}.json`);
	let api = null;
	let source = null;
	if (existsSync(cachePath)) {
		try {
			api = JSON.parse(readFileSync(cachePath, "utf8"));
			source = "cache";
		} catch (error) {
			console.error(`coverage ui: cache at ${cachePath} unreadable (${error.message}) — refetching`);
		}
	}
	if (!api) {
		try {
			const response = await fetch(`https://lua-api.factorio.com/${pin}/runtime-api.json`);
			if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
			const body = await response.text();
			api = JSON.parse(body);
			writeFileSync(cachePath, body);
			source = "fetched";
		} catch (error) {
			console.error(`coverage ui: full docs unavailable (${error.message}) — info panels will fall back`);
			return { source: "unavailable", byKey: new Map() };
		}
	}
	if (api.application_version !== pin) {
		console.error(`coverage ui: cached/fetched docs are for ${api.application_version}, not ${pin} — ignoring`);
		return { source: "unavailable", byKey: new Map() };
	}
	const byKey = new Map();
	for (const cls of api.classes) {
		for (const attribute of cls.attributes) {
			byKey.set(`${cls.name}.${attribute.name}`, {
				text: plainText(attribute.description),
				readType: formatType(attribute.read_type),
				writeType: formatType(attribute.write_type),
			});
		}
	}
	return { source, byKey };
}

function revision(entries) {
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function pageModel(classes, richDocs) {
	const triage = loadTriage();
	const readings = galleryEvidence(loadIndex().application_version);
	const report = coverageOffline({ classes, triage, gallery: readings });
	const enrich = row => {
		const rich = richDocs.byKey.get(`${row.definingClass}.${row.attribute}`);
		return {
			...row,
			info: rich ? {
				text: rich.text || "(upstream carries no description)",
				type: [
					rich.readType ? `Read: ${rich.readType}` : null,
					rich.writeType ? `Write: ${rich.writeType}` : null,
				].filter(Boolean).join("   "),
				definedOn: row.definingClass,
			} : null,
		};
	};
	return {
		pin: report.pin, revision: revision(triage),
		observationCoverage: report.observationCoverage,
		classes: report.classes,
		transfer: transferEvidence(readings, report.pin),
		groups: report.byClass.map(cls => ({
			className: cls.className, decidedOnly: cls.decidedOnly,
			apiWarning: cls.apiWarning,
			writable: cls.writable,
			sections: [
				...(cls.universal.length
					? [{ title: "Universal (no subclass restriction)", rows: cls.universal.map(enrich) }] : []),
				...cls.subclassSections.map(s => ({ title: s.subclass, rows: s.rows.map(enrich) })),
			],
		})),
	};
}

const assets = new Map([
	["/dashboard.css", "text/css"],
	["/dashboard.mjs", "text/javascript"],
	["/editor.mjs", "text/javascript"],
]);

function renderPage(model) {
	const page = readFileSync(new URL("./dashboard/index.html", import.meta.url), "utf8");
	return page.replace("<!--model-->", () => JSON.stringify(model).replaceAll("<", "\\u003c"));
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", chunk => {
			size += chunk.length;
			if (size > 1_048_576) { reject(new Error("request body over 1MB")); req.destroy(); return; }
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

export async function startTriageUi({ classes, port = 3199, offline = false } = {}) {
	const pin = loadIndex().application_version;
	const richDocs = offline ? { source: "offline", byKey: new Map() } : await loadRichDocs(pin);
	console.log(`coverage ui: full upstream docs ${richDocs.source} (${richDocs.byKey.size} attributes)`);
	const server = http.createServer(async (req, res) => {
		try {
			res.setHeader("cache-control", "no-store");
			if (req.method === "GET" && assets.has(req.url)) {
				res.setHeader("content-type", assets.get(req.url) + "; charset=utf-8");
				res.end(readFileSync(new URL("./dashboard" + req.url, import.meta.url)));
				return;
			}
			if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?"))) {
				const page = renderPage(pageModel(classes, richDocs));
				res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				res.end(page);
				return;
			}
			if (req.method === "POST" && req.url === "/save") {
				res.setHeader("content-type", "application/json");
				try {
					if (req.headers["content-type"] !== "application/json" ||
						req.headers.origin !== "http://127.0.0.1:" + server.address().port) throw new Error("Use the local editor");
					const body = JSON.parse(await readBody(req));
					const current = loadTriage();
					if (revision(current) !== body.revision) throw new Error("The ledger changed. Save a copy of your edits before reloading.");
					const next = applyDecisions(current, body.changes, classes ?? contractClasses(current));
					writeTriageFile(next);
					res.end(JSON.stringify({ ok: true, entries: next.length }));
				} catch (error) {
					console.warn("Dashboard save rejected", error.message);
					res.statusCode = 400;
					res.end(JSON.stringify({ ok: false, problems: [error.message] }));
				}
				return;
			}
			res.writeHead(404, { "content-type": "text/plain" });
			res.end("not found");
		} catch (error) {
			console.error(`coverage ui: ${error.stack || error}`);
			res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: false, problems: [String(error.message || error)] }));
		}
	});
	return new Promise((resolve, reject) => {
		server.on("error", reject);
		server.listen(port, "127.0.0.1", () => {
			const actual = server.address().port;
			console.log(`Transfer dashboard at http://127.0.0.1:${actual}/  (Ctrl+C to stop)`);
			resolve(server);
		});
	});
}
