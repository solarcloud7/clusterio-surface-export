"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { AssetLibraryIcons } = require("../dist/node/lib/connections/asset-library.js");
const { startPage } = require("./page-harness.cjs");

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

test("controller adapter serves PNG bytes and dimensions from createTestLibrary without leaking paths", async t => {
	const { createTestLibrary } = await import("@solarcloud7/clusterio-asset-library/testing");
	const library = createTestLibrary({
		packId: 1,
		icons: [{ type: "planet", name: "nauvis", color: [40, 120, 220, 255] }],
	});
	t.after(() => library.stop());

	const adapter = new AssetLibraryIcons(library.context);
	t.after(() => adapter.close());
	await adapter.connect();

	const response = await adapter.getLocationIcon({ name: "nauvis" });
	assert.equal(response.available, true);
	assert.equal(response.width, 128);
	assert.equal(response.height, 128);
	assert.equal(response.packId, 1);
	assert.equal(typeof response.identity, "string");
	assert.ok(response.identity.length > 0);
	assert.deepEqual(
		Object.keys(response).sort(),
		["available", "height", "identity", "packId", "pngBase64", "width"],
	);
	const png = Buffer.from(response.pngBase64, "base64");
	assert.deepEqual(png.subarray(0, 8), PNG_MAGIC);

	assert.deepEqual(await adapter.getLocationIcon({ name: "aquilo" }), { available: false });
	assert.deepEqual(await adapter.getLocationIcon({ name: "" }), { available: false });
	assert.deepEqual(await adapter.getLocationIcon({ name: "x".repeat(201) }), { available: false });
	assert.deepEqual(await adapter.getLocationIcon({ name: "nauvis", instanceId: 999 }), { available: false });
	assert.deepEqual(library.warnings, []);
});

test("controller adapter degrades cleanly when Asset Library package is not installed", async () => {
	const warnings = [];
	const adapter = new AssetLibraryIcons(
		{
			logger: { warn: message => warnings.push(message) },
			controller: {
				modPacks: new Map(),
				instances: new Map(),
				config: { get: () => undefined },
			},
		},
		{
			loadLibrary: async () => {
				throw Object.assign(new Error("Cannot find package '@solarcloud7/clusterio-asset-library'"), { code: "ERR_MODULE_NOT_FOUND" });
			},
		},
	);
	await adapter.connect();
	assert.deepEqual(await adapter.getLocationIcon({ name: "nauvis" }), { available: false });
	assert.deepEqual(warnings, []);
	await adapter.close();
});

test("controller adapter distinguishes identically named icons across packs and retries once on STALE", async () => {
	const pngPackA = Buffer.concat([PNG_MAGIC, Buffer.from("pack-a-nauvis")]);
	const pngPackB = Buffer.concat([PNG_MAGIC, Buffer.from("pack-b-nauvis")]);
	let packAAttempts = 0;

	const makePack = (packId, pngBytes, staleFirst = false) => ({
		snapshot: async () => {
			const attempt = staleFirst ? ++packAAttempts : 2;
			return {
				packId,
				identity: `pack-${packId}-rev-${attempt}`,
				getIcon: async ({ category, name }) => {
					assert.equal(category, "space-location");
					if (name !== "nauvis") return undefined;
					return { width: 64, height: 64, toPNG: async () => pngBytes };
				},
				assertCurrent: () => {
					if (staleFirst && attempt === 1) {
						throw Object.assign(new Error("stale snapshot"), { code: "STALE" });
					}
				},
			};
		},
	});

	const adapter = new AssetLibraryIcons(
		{
			controller: {
				modPacks: new Map([[1, {}], [2, {}]]),
				instances: new Map([
					[10, { id: 10, isDeleted: false }],
					[20, { id: 20, isDeleted: true }],
				]),
				config: { get: () => 1 },
			},
		},
		{
			loadLibrary: async () => ({
				AssetLibrary: {
					connect: async () => ({
						principal: () => makePack(1, pngPackA),
						forPack: id => makePack(id, id === 1 ? pngPackA : pngPackB, id === 1),
						forInstance: id => makePack(id === 10 ? 1 : 2, id === 10 ? pngPackA : pngPackB),
						close: async () => {},
					}),
				},
			}),
		},
	);
	await adapter.connect();

	const first = await adapter.getLocationIcon({ name: "nauvis", modPackId: 1 });
	const second = await adapter.getLocationIcon({ name: "nauvis", modPackId: 2 });
	assert.equal(packAAttempts, 2, "stale snapshot must retry once");
	assert.equal(first.available, true);
	assert.equal(second.available, true);
	assert.equal(first.packId, 1);
	assert.equal(second.packId, 2);
	assert.notEqual(first.pngBase64, second.pngBase64);
	assert.equal(first.pngBase64, pngPackA.toString("base64"));
	assert.equal(second.pngBase64, pngPackB.toString("base64"));
	assert.deepEqual(await adapter.getLocationIcon({ name: "nauvis", instanceId: 20 }), { available: false });
	await adapter.close();
});

test("PlanetIcon discards late in-flight responses when switching destinations and falls back cleanly", async t => {
	const page = await startPage();
	t.after(() => page.close());

	class DomNode {
		constructor(type, name, doc) {
			Object.assign(this, {
				nodeType: type, nodeName: name, tagName: name, ownerDocument: doc,
				namespaceURI: "http://www.w3.org/1999/xhtml",
				childNodes: [], parentNode: null, attributes: {}, style: {},
			});
		}
		get firstChild() { return this.childNodes[0] ?? null; }
		get lastChild() { return this.childNodes.at(-1) ?? null; }
		get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
		insertBefore(child, before) {
			child.parentNode?.removeChild(child);
			this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
			child.parentNode = this;
			return child;
		}
		appendChild(child) { return this.insertBefore(child, null); }
		removeChild(child) { this.childNodes.splice(this.childNodes.indexOf(child), 1); child.parentNode = null; return child; }
		setAttribute(name, value) { this.attributes[name] = String(value); }
		removeAttribute(name) { delete this.attributes[name]; }
		addEventListener() {}
		removeEventListener() {}
		all() { return this.childNodes.flatMap(child => [child, ...child.all()]); }
		get props() { return this[Object.keys(this).find(key => key.startsWith("__reactProps$"))] ?? {}; }
	}
	const doc = new DomNode(9, "#document");
	doc.createElement = name => new DomNode(1, name.toUpperCase(), doc);
	doc.createElementNS = (ns, name) => Object.assign(new DomNode(1, name, doc), { namespaceURI: ns });
	doc.createTextNode = text => Object.assign(new DomNode(3, "#text", doc), { nodeValue: text });
	doc.documentElement = doc.body = doc.createElement("body");
	doc.activeElement = doc.body;
	const win = { document: doc, HTMLIFrameElement: class {}, addEventListener() {}, removeEventListener() {} };
	doc.defaultView = win;
	Object.assign(globalThis, { document: doc, window: win, IS_REACT_ACT_ENVIRONMENT: true });

	const { act, createElement } = await import("react");
	const { createRoot } = await import("react-dom/client");
	const { LocationIconProvider, IconPackScope, PlanetIcon } = await page.load("/web/shared/icons.tsx");

	const pending = new Map();
	const loader = query => {
		const d = deferred();
		pending.set(`${query.instanceId}|${query.modPackId}|${query.name}`, d);
		return d.promise;
	};

	const container = doc.createElement("div");
	const root = createRoot(container);
	t.after(() => act(async () => root.unmount()));

	const renderAt = (instanceId, modPackId, name = "nauvis", size = 24) => act(async () => {
		root.render(createElement(
			LocationIconProvider,
			{ loader },
			createElement(IconPackScope, { instanceId, modPackId }, createElement(PlanetIcon, { name, size })),
		));
		await new Promise(resolve => setImmediate(resolve));
	});

	await renderAt(1, 10, "nauvis", 24);
	await renderAt(2, 20, "nauvis", 24);

	assert.ok(pending.has("1|10|nauvis"));
	assert.ok(pending.has("2|20|nauvis"));

	await act(async () => {
		pending.get("2|20|nauvis").resolve({ available: true, pngBase64: "UEFDS19C", width: 128, height: 128, packId: 20 });
		await new Promise(resolve => setImmediate(resolve));
	});
	await act(async () => {
		pending.get("1|10|nauvis").resolve({ available: true, pngBase64: "UEFDS19B", width: 128, height: 128, packId: 10 });
		await new Promise(resolve => setImmediate(resolve));
	});

	const img = container.all().find(node => node.nodeName === "IMG");
	assert.ok(img, "expected Asset Library image to render for destination 2");
	assert.equal(img.props.src, "data:image/png;base64,UEFDS19C", "late pack A response must be discarded");
	assert.equal(img.props["data-icon-pack-id"], 20);
	assert.equal(img.props.width, 24);
	assert.equal(img.props.height, 24);

	// Missing icon falls back to fixed-size ProtoIcon wrapper without an Asset Library <img>.
	await renderAt(3, 30, "vulcanus", 20);
	await act(async () => {
		pending.get("3|30|vulcanus").resolve({ available: false });
		await new Promise(resolve => setImmediate(resolve));
	});
	const fallbackImg = container.all().find(node => node.nodeName === "IMG");
	assert.equal(fallbackImg, undefined, "unavailable icon must fall back without rendering an Asset Library <img>");
	const box = container.all().find(node => node.nodeName === "SPAN" && node.props.style?.width === 20 && node.props.style?.height === 20);
	assert.ok(box, "fallback must keep the exact fixed box dimensions");
});
