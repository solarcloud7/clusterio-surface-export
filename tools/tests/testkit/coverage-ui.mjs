// Loopback editor. Each save patches only changed decisions against the revision displayed.
import { createHash } from "node:crypto";
import http from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadIndex } from "./api-oracle.mjs";
import {
	DEFAULT_CLASSES, DISPOSITIONS, applyDecisions, coverageOffline,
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
	const report = coverageOffline({ classes, triage });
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
		classes: report.classes,
		dispositions: DISPOSITIONS,
		docsSource: richDocs.source,
		groups: report.byClass.map(cls => ({
			className: cls.className,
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

function dashboard(model) {
	const byId = id => document.getElementById(id);
	const rows = [];
	const edits = new Map();
	const storage = ["property-edits", model.pin, ...model.classes, model.revision].join("-");
	const labels = { open: "Undecided", track: "Wanted", derived: "Derived", ignore: "Excluded" };
	const save = byId("save");
	const message = byId("message");
	let draft = {};
	try { draft = JSON.parse(localStorage.getItem(storage) || "{}"); }
	catch (error) {
		console.warn("Could not load local drafts", error);
		message.textContent = "Unable to load local drafts.";
	}

	function add(parent, tag, text = "", style = "") {
		const el = document.createElement(tag);
		el.textContent = text;
		el.className = style;
		parent.append(el);
		return el;
	}

	function refresh() {
		const query = byId("query").value.toLowerCase().trim();
		const filter = byId("status").value;
		let visible = 0, wanted = 0;
		for (const { el, row, select, key } of rows) {
			const matches = !filter || select.value === filter ||
				(filter === "review" && (row.original || row.api === "review")) ||
				(filter === "mapped" && row.implementation !== "unknown");
			el.hidden = !matches || ![key, row.doc, row.reason, ...row.warnings].join(" ").toLowerCase().includes(query);
			if (!el.hidden) visible++;
			if (select.value === "track") wanted++;
		}
		for (const section of document.querySelectorAll("section, article")) {
			section.hidden = !section.querySelector(".row:not([hidden]), .api-warning");
		}
		byId("count").textContent = visible + " of " + rows.length + " shown · " + wanted + " wanted";
		save.disabled = !edits.size;
		save.textContent = edits.size ? "Save " + edits.size + " changes" : "Saved";
	}

	function editor(parent, row) {
		const key = row.class + "." + row.attribute;
		const el = add(parent, "div", "", "row");
		const left = add(el, "div");
		const title = add(left, row.docUrl ? "a" : "strong", row.attribute);
		if (row.docUrl) { title.href = row.docUrl; title.target = "_blank"; }
		add(left, "div", row.doc || "");
		if (row.info) {
			const info = add(left, "details");
			add(info, "summary", "API details");
			add(info, "div", row.info.type + " · " + row.info.definedOn);
			add(info, "div", row.info.text);
		}
		for (const w of row.warnings) add(left, "div", w, "note");
		if (row.original) add(left, "div", "Originally " + labels[row.original.disposition] +
			" (" + row.original.revision + ") · " + row.original.reason, "note");
		const controls = add(el, "div");
		const label = add(controls, "label");
		const wanted = add(label, "input");
		wanted.type = "checkbox";
		label.append(" Wanted");
		const select = add(controls, "select");
		select.setAttribute("aria-label", key + " decision");
		for (const [value, name] of Object.entries(labels)) add(select, "option", name).value = value;
		const reason = add(controls, "textarea");
		reason.setAttribute("aria-label", key + " reason");
		reason.placeholder = "Reason for decision";
		const status = add(el, "div", "", "evidence");
		add(status, "div", "Implementation · " + row.implementation);
		add(status, "div", "Verification · " + row.verification, row.verification);
		if (row.scope) add(status, "small", row.scope);
		if (row.contract) {
			add(left, "p", row.contract);
			add(status, "div", row.evidence);
			add(status, "small", row.fixture);
		}
		rows.push({ el, row, select, key });
		const initial = row.disposition || "open";
		select.value = draft[key]?.disposition ?? initial;
		reason.value = draft[key]?.reason ?? row.reason ?? "";
		function update() {
			wanted.checked = select.value === "track";
			reason.disabled = select.value === "open";
			const text = reason.disabled ? "" : reason.value.trim();
			if (select.value === initial && text === (row.reason || "")) edits.delete(key);
			else edits.set(key, { class: row.class, attribute: row.attribute, disposition: select.value, reason: text });
			el.dataset.choice = select.value;
			el.classList.toggle("dirty", edits.has(key));
		}
		update();
		function change() {
			update();
			try { localStorage.setItem(storage, JSON.stringify(Object.fromEntries(edits))); }
			catch (error) {
				console.warn("Could not store draft", error);
				message.textContent = "Local draft storage unavailable.";
			}
			refresh();
		}
		select.onchange = () => {
			if (select.value === initial) reason.value = row.reason || "";
			else if (reason.value === row.reason) reason.value = "";
			change();
		};
		wanted.onchange = () => {
			select.value = wanted.checked ? "track" : (initial === "track" ? "open" : initial);
			select.onchange();
		};
		reason.oninput = change;
	}

	for (const group of model.groups) {
		const article = add(byId("list"), "article");
		add(article, "h2", group.className + " · " + group.writable + " writable");
		if (group.apiWarning) add(article, "p", group.apiWarning, "api-warning note");
		for (const part of group.sections) {
			const section = add(article, "section");
			add(section, "h3", part.title);
			for (const row of part.rows) editor(section, row);
		}
	}
	byId("query").oninput = byId("status").onchange = refresh;
	refresh();
	if (edits.size) message.textContent = "Recovered unsaved edits. Review them before saving.";
	save.onclick = async () => {
		byId("list").inert = true;
		save.disabled = true;
		try {
			const response = await fetch("/save", {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ revision: model.revision, changes: Array.from(edits.values()) }),
			});
			const result = await response.json();
			if (!result.ok) throw new Error(result.problems.join(" · "));
			try { localStorage.removeItem(storage); }
			catch (error) { console.warn("Could not clear saved draft", error); }
			location.reload();
		} catch (error) {
			message.textContent = "Save failed. " + error.message;
			const download = add(message, "a", " Download unsaved edits");
			download.href = "data:application/json;charset=utf-8," +
				encodeURIComponent(JSON.stringify(Array.from(edits.values()), null, 2));
			download.download = "unsaved-property-decisions.json";
			byId("list").inert = false;
			refresh();
		}
	};
}

function renderPage(model) {
	const data = JSON.stringify(model).replace(/</g, "\\u003c");
	return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Transfer support · Factorio ${model.pin}</title>
<style>
	body { margin:0 auto; max-width:1300px; background:#12171e; color:#d6dfe8; font:14px/1.5 system-ui; color-scheme:dark }
	main,header { padding:12px 20px }
	header { position:sticky; top:0; background:#19212c; border-bottom:1px solid #394757; z-index:1 }
	nav { display:flex; flex-wrap:wrap; gap:12px; align-items:center }
	input,button,select,textarea { font:inherit; border:1px solid #405063; border-radius:5px; padding:6px; background:#101721; color:inherit }
	input[type=search] { flex:1 } button { background:#2568b5; padding:6px 16px } button:disabled { background:#283448 }
	textarea { display:block; margin-top:6px; box-sizing:border-box; width:100%; resize:vertical }
	textarea:disabled { display:none } label { margin-right:12px } a,summary { color:#8fc9ff } a { font:600 14px monospace }
	h2 { margin-bottom:0 } h3 { color:#a9b7c9; font-size:14px }
	.row:not([hidden]) { display:grid; grid-template-columns:minmax(0, 1fr) 300px 248px; gap:16px; background:#1b232e; margin:4px 0;
		border-left:3px solid #394757; padding:12px; overflow-wrap:anywhere }
	.row[data-choice=track] { border-color:#6baeff } .row[data-choice=derived] { border-color:#b596ed }
	.dirty { outline:1px dashed #ffd38b } .note,#message { color:#f3c982 } .evidence { color:#b8c7d9 }
	.passed { color:#83e2bb } .failed { color:#ff9696 } #count { font-size:13px }
	@media(max-width:930px){ .row:not([hidden]) {grid-template-columns:1fr} }
</style></head><body>
<header><nav><strong>Transfer support · ${model.pin}</strong>
<input id="query" type="search" aria-label="Search" placeholder="Search property, class or reason">
<select id="status" aria-label="Filter"><option value="">All decisions</option><option value="track">Wanted</option>
<option value="open">Undecided</option><option value="derived">Derived</option><option value="ignore">Excluded</option>
<option value="review">Changed decisions or API</option><option value="mapped">Mapped properties</option></select>
<span id="count"></span><button id="save" disabled>Saved</button></nav><div id="message" role="status"></div></header>
<main><div id="list"></div></main>
<script>(${dashboard.toString()})(${data});</script></body></html>`;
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

export async function startTriageUi({ classes = DEFAULT_CLASSES, port = 3199, offline = false } = {}) {
	const pin = loadIndex().application_version;
	const richDocs = offline ? { source: "offline", byKey: new Map() } : await loadRichDocs(pin);
	console.log(`coverage ui: full upstream docs ${richDocs.source} (${richDocs.byKey.size} attributes)`);
	const server = http.createServer(async (req, res) => {
		try {
			if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?"))) {
				res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				res.end(renderPage(pageModel(classes, richDocs)));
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
					const next = applyDecisions(current, body.changes, classes);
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
			console.log(`coverage triage UI: http://127.0.0.1:${actual}/  (Ctrl+C to stop; Save writes coverage-triage.json)`);
			resolve(server);
		});
	});
}
