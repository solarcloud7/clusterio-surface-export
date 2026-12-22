export function mountEditor(model) {
	const byId = id => document.getElementById(id);
	const rows = [];
	const edits = new Map();
	const storage = ["property-edits", model.pin, ...model.classes, model.revision].join("-");
	const labels = { open: "Undecided", track: "Wanted", derived: "Derived", ignore: "Excluded", defer: "Deferred" };
	const save = byId("save");
	const message = byId("message");
	let saving = false;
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
				(select.value === "track" && row.verification === filter) ||
				(filter === "review" && (row.original || row.api !== "writable")) ||
				(filter === "mapped" && row.implementation !== "unknown");
			// The save covers the whole draft. Keep every pending change visible even under a filter.
			el.hidden = !edits.has(key) && (!matches ||
				![key, row.doc, row.contract, row.reason, ...row.warnings].join(" ").toLowerCase().includes(query));
			if (!el.hidden) visible++;
			if (select.value === "track") wanted++;
		}
		for (const section of byId("list").querySelectorAll("section, article")) {
			section.hidden = !section.querySelector(".row:not([hidden]), .api-warning");
		}
		byId("count").textContent = visible + " of " + rows.length + " shown · " + wanted + " wanted";
		byId("no-results").hidden = visible > 0;
		byId("decisions-link").textContent = edits.size ? "Property decisions · " + edits.size + " unsaved" : "Property decisions";
		byId("draft-note").hidden = !edits.size;
		byId("draft-warning").hidden = !edits.size;
		byId("refresh").disabled = saving || !!edits.size;
		save.disabled = saving || !edits.size;
		save.textContent = saving ? "Saving…" : !edits.size ? "Saved" : edits.size === 1 ? "Save 1 change" : "Save " + edits.size + " changes";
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
		wanted.setAttribute("aria-label", "Wanted " + key);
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
			add(status, "a", "View transfer evidence →").href = "#evidence";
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
		add(article, "h2", group.className + (group.decidedOnly ? " · decided only" : " · " + group.writable + " writable"));
		if (group.apiWarning) add(article, "p", group.apiWarning, "api-warning note");
		for (const part of group.sections) {
			const section = add(article, "section");
			add(section, "h3", part.title);
			for (const row of part.rows) editor(section, row);
		}
	}
	byId("query").oninput = refresh;
	byId("status").onchange = () => {
		const filter = byId("status").value;
		history.replaceState(null, "", "#decisions" + (filter ? "/" + filter : ""));
		refresh();
	};
	if (edits.size) message.textContent = "Recovered unsaved edits. Review them before saving.";
	refresh();
	save.onclick = async () => {
		if (saving || !edits.size) return;
		saving = true;
		byId("list").inert = true;
		refresh();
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
			saving = false;
			refresh();
		}
	};
	return filter => {
		byId("status").value = filter || "";
		byId("query").value = "";
		refresh();
	};
}
