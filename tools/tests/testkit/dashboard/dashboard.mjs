import { mountEditor } from "./editor.mjs";

const byId = id => document.getElementById(id);
const model = JSON.parse(byId("model").textContent);
const { transfer } = model;
const scenes = document.querySelectorAll("[data-scene]");
const stages = { source: "Original", transfer: "Arrived", refusal: "Return refused", return: "Back home" };

function add(parent, tag, text, className = "") {
	const el = document.createElement(tag);
	el.className = className;
	el.textContent = text;
	parent.append(el);
	return el;
}

function display(name) {
	return name[0].toUpperCase() + name.slice(1).replaceAll("-", " ").replace(/mk(\d+)/, "MK$1");
}

function magazine(cell, count, original) {
	if (count == null) {
		add(cell, "span", "—", "muted").setAttribute("aria-label", "Not measured");
		return;
	}
	if (count !== original) cell.classList.add("changed");
	const meter = add(cell, "span", "", "rounds");
	meter.setAttribute("aria-hidden", "true");
	for (let n = 0; n < 10; n++) add(meter, "i", "", n < count ? "filled" : "");
	add(cell, "span", count);
	if (count !== original) add(cell, "span", " (was " + original + ")", "was");
}

function checkpoints(points) {
	const labels = ["Checkpoint", "Left pickup", "Right pickup", ...transfer.magazines.map(n => "Slot " + n), "Total rounds"];
	byId("columns").replaceChildren();
	for (const name of labels) add(byId("columns"), "th", name).scope = "col";
	const table = byId("points");
	table.replaceChildren();
	const original = points[0];
	for (const point of points) {
		const { stage, host, platform, pickup, rounds } = point;
		const tr = add(table, "tr", "");
		const title = stage === "rejected" ? "Rejected copy" :
			stage === "refusal" && host === original.host ? "Source retained" : stages[stage];
		const first = add(tr, "th", title);
		first.scope = "row";
		add(first, "span", "Game " + host + (stage === "rejected" ? " · Discarded" : " · #" + platform), "muted");
		for (const [value, expected] of [[pickup, original.pickup], [point.right, original.right]]) {
			const flag = add(tr, "td", value == null ? "Unknown" : value ? "On" : "Off");
			if (value == null) flag.className = "unknown";
			else if (value !== expected) flag.className = "changed";
		}
		for (const [i, count] of original.rounds.entries()) {
			magazine(add(tr, "td", ""), rounds?.[i], count);
		}
		const total = rounds?.every(Number.isInteger) ? rounds.reduce((a, b) => a + b) : null;
		add(tr, "td", total ?? "—");
		for (const cell of tr.cells) cell.dataset.label = labels[cell.cellIndex];
	}
}

function inventory({ inventory, matching }) {
	byId("chest-label").textContent = "Inspect all " + inventory.length + " original stacks";
	byId("items").replaceChildren();
	byId("equipment").replaceChildren();
	for (const item of inventory) {
		const tr = add(byId("items"), "tr", "");
		add(tr, "th", item.slot).scope = "row";
		add(tr, "td", display(item.name) + (item.rounds == null ? "" : " · " + item.rounds + " rounds"));
		add(tr, "td", display(item.quality), item.quality === "rare" ? "rare" : "");
		add(tr, "td", item.count).dataset.label = "Count";
		const same = matching.includes(item.slot);
		add(tr, "td", same ? "Matched" : "Changed", same ? "muted" : "changed");
		for (const [position, gear] of Object.entries(item.grid ?? {})) {
			const state = gear.energy != null ? gear.energy / 1e6 + " MJ" :
				gear.shield != null ? gear.shield + " / " + gear.maxShield + " shield" : "";
			add(byId("equipment"), "div", ["Armor grid (" + position + ")", display(gear.quality),
				display(gear.name).replace(/ equipment$/, ""), state].filter(Boolean).join(" · "));
		}
	}
}

function ownership(points) {
	const list = byId("receipts");
	list.replaceChildren();
	for (const p of points) {
		if (p.stage === "rejected") continue;
		const owner = "Game " + p.host;
		if (p.stage === "source") add(list, "li", owner + " started with platform #" + p.platform + ".");
		else if (p.stage === "refusal") {
			add(list, "li", "After refusal, " + owner + " held the unlocked original #" + p.platform + ". No copy remained on Game " + p.to + ".");
		} else {
			add(list, "li", owner + " released #" + p.platform + " with a matching receipt. Game " + p.from + " removed its original.");
		}
	}
}

function showScene(name) {
	const sample = transfer[name];
	for (const button of scenes) {
		button.disabled = !transfer[button.dataset.scene];
		button.setAttribute("aria-pressed", String(name === button.dataset.scene));
	}
	const out = byId("outcome");
	out.replaceChildren();
	byId("empty").hidden = !!sample.points;
	byId("reading").hidden = !sample.points;
	if (!sample.points) {
		add(out, "strong", sample.verification === "failed" ? "Failed" : "Unknown", sample.verification);
		add(out, "span", sample.reason);
		return;
	}
	const { points, verification, matching, injections } = sample;
	const example = name === "swap" || name === "missing";
	const match = matching.length + " stacks matched";
	const summary = byId("summary");
	if (example) {
		add(out, "strong", display(verification) + " · " + (name === "swap" ? "Rounds swapped" : "Pickup reading missing"), verification);
		add(out, "span", "Simulation · Only a copy of the arrival readings was edited");
		summary.textContent = name === "swap" ?
			matching.length + " of " + sample.inventory.length + " stacks matched. The total stayed the same, but both magazines changed." :
			match + ". Without the inserter reading, we can’t verify that left pickup stayed off.";
	} else if (verification !== "passed") {
		add(out, "strong", display(verification), verification);
		add(out, "span", sample.reason);
		summary.textContent = "Recorded checkpoints only. Any later unmeasured state is unknown.";
	} else if (injections) {
		add(out, "strong", "Rejected · Source preserved", "passed");
		add(out, "span", "Recorded fault test · " + injections.destination + " destination fault, " + injections.source + " source faults");
		summary.textContent = "The restore turned left pickup on. After refusal the original was unlocked and all " + matching.length +
			" stacks matched. Dashes mark unmeasured values.";
	} else {
		add(out, "strong", "Passed · Platform returned", "passed");
		const route = points.filter(p => p.stage !== "refusal").map(p => "Game " + p.host);
		add(out, "span", "Recorded run · " + route.join(" → "));
		const kept = points.find(p => p.stage === "refusal");
		summary.textContent = match + " at every checkpoint. After the forced refusal, Game " + kept.host +
			" held the unlocked original. The retry succeeded.";
	}
	checkpoints(points);
	inventory(sample);
	byId("ownership").hidden = example;
	if (!example) ownership(points);
}

function coverage() {
	const proof = transfer.checked;
	if (proof) {
		byId("protection").hidden = false;
		const { plates, refusals } = proof;
		const checks = byId("checks");
		add(checks, "li", `Item loss · Game 2 counted ${plates.destination} of ${plates.before} plates. Game 1 kept all ${plates.after} and unlocked.`);
		if (refusals) {
			add(checks, "li", "Pickup settings · Changing either lane separately blocked the transfer.");
			add(checks, "li", `Magazine state · Swapping the rounds to ${refusals.rounds.join(" and ")} blocked deletion. An unreadable magazine also stopped the transfer.`);
			add(checks, "li", `Recovery · A full hub left the pod intact. An interrupted belt restore retained a ${refusals.recovery}-round recovery record.`);
		} else add(checks, "li", "Pickup, magazine and recovery fault checks are unconfirmed for this run.", "muted");
		byId("scope").textContent = "Verified means the named fixture matched. Only selected settings and inventory checks block deletion. " +
			`The extra property transfer took ${(proof.transferMs / 1000).toFixed(1)} s. Its two reads took ${proof.readMs.join(" and ")} ms including communication.`;
	}
	const rows = model.groups.flatMap(g => g.sections.flatMap(section => section.rows));
	const wanted = rows.filter(r => r.disposition === "track");
	const verified = wanted.filter(r => r.verification === "passed").length;
	byId("coverage-text").textContent = verified + " of " + wanted.length + " wanted properties verified";
	const list = byId("counts");
	for (const [key, title] of Object.entries({ passed: "verified", failed: "failed", unknown: "unknown" })) {
		const count = wanted.filter(r => r.verification === key).length;
		if (count) add(byId("coverage-bar"), "span", "", key).style.flex = count;
		add(list, "a", count + " " + title, count ? key : key + " zero").href = "#decisions/" + key;
	}
	for (const [key, title] of Object.entries({ open: "undecided", derived: "derived", ignore: "excluded", defer: "deferred" })) {
		const count = rows.filter(r => (r.disposition ?? "open") === key).length;
		add(list, "a", count + " " + title).href = "#decisions/" + key;
	}
}

const filterEditor = mountEditor(model);
function navigate() {
	const [page, filter] = location.hash.slice(1).split("/");
	const editing = page === "decisions";
	byId("proof").hidden = editing;
	byId("editor").hidden = !editing;
	for (const link of document.querySelectorAll("nav a")) link.removeAttribute("aria-current");
	byId(editing ? "decisions-link" : "evidence-link").setAttribute("aria-current", "page");
	document.title = (editing ? "Property decisions" : "Transfer evidence") + " · Surface Export";
	if (editing) filterEditor(filter);
	else showScene("round");
	window.scrollTo(0, 0);
}

const record = transfer.record;
const metadata = ["Factorio " + model.pin];
if (record) {
	metadata.push(record.head.slice(0, 8) + (record.dirty ? " + local edits" : ""));
	metadata.push(new Date(record.started).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
}
byId("record").textContent = metadata.join(" · ") + " — " + model.observationCoverage;
byId("refresh").onclick = () => location.reload();
for (const button of scenes) button.onclick = () => showScene(button.dataset.scene);
coverage();
window.addEventListener("hashchange", navigate);
navigate();
