"use strict";

// Runs the components of the page with the real React, so that a test can press a button and read what is shown.
// The browser and the component libraries are stand-ins: they keep the texts, the handlers and what is disabled, not the looks.

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const messages = require("../dist/node/messages.js");

const root = path.join(__dirname, "..");
const LIBRARIES = ["antd", "@ant-design/icons", "@xyflow/react"];

/** Just enough of a document for react-dom: it only builds a tree here, nothing is drawn. */
class Node {
	constructor(type, name, document) {
		Object.assign(this, { nodeType: type, nodeName: name, tagName: name, ownerDocument: document, namespaceURI: "http://www.w3.org/1999/xhtml",
			childNodes: [], parentNode: null, attributes: {}, style: {} });
	}
	get firstChild() { return this.childNodes[0] ?? null; }
	get lastChild() { return this.childNodes.at(-1) ?? null; }
	get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
	get textContent() { return this.nodeType === 3 ? this.nodeValue : this.childNodes.map(child => child.textContent).join(" "); }
	set textContent(text) { this.childNodes = text ? [Object.assign(new Node(3, "#text", this.ownerDocument), { nodeValue: text, parentNode: this })] : []; }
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
	/** What React was given for this element. */
	get props() { return this[Object.keys(this).find(key => key.startsWith("__reactProps$"))] ?? {}; }
}

function installBrowser() {
	const document = new Node(9, "#document");
	document.createElement = name => new Node(1, name.toUpperCase(), document);
	document.createElementNS = (namespaceURI, name) => Object.assign(new Node(1, name, document), { namespaceURI });
	document.createTextNode = text => Object.assign(new Node(3, "#text", document), { nodeValue: text });
	document.documentElement = document.body = document.createElement("body");
	document.body.classList = { add() {}, remove() {} };
	document.activeElement = document.body;
	document.visibilityState = "visible";
	const stored = new Map();
	const window = { document, HTMLIFrameElement: class {}, location: { search: "", pathname: "/surface-export" }, history: { replaceState() {} },
		addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) } };
	document.defaultView = window;
	Object.assign(globalThis, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
}

const STAND_INS = `
import { createElement as h, useState } from "react";
export const said = [], questions = [], canvas = {};
const speak = level => (content, seconds) => { said.push({ level, content: content?.content ?? content, seconds: content?.duration ?? seconds }); };
export const message = { success: speak("success"), info: speak("info"), warning: speak("warning"), error: speak("error") };
export const notification = message;
const show = ({ title, message: heading, description, label, action, children, ...props }) => h("div", { "data-testid": props["data-testid"], "data-type": props.type, role: props.role },
	title, heading, description, label, children, action);
export const Button = ({ children, title, icon, loading, danger, type, size, disabled, ...props }) => h("button", { ...props, title, disabled: Boolean(disabled) }, children ?? props["aria-label"]);
export const ControlButton = Button;
export const Alert = show, Space = show, Tooltip = ({ children }) => children ?? null, Tag = show, Badge = show, Empty = show, Panel = show, Controls = show;
export const Typography = { Text: show };
export const Spin = () => h("div", null, "(spinner)");
const field = kind => ({ value, onChange, options, ...props }) => h(kind, { onChange, options, "aria-label": props["aria-label"], placeholder: props.placeholder, "data-value": value });
export const InputNumber = field("input"), Select = field("select"), Input = field("input"), Switch = field("input"), Upload = ({ children, onChange }) => h("label", { onChange }, children);
export const Modal = ({ open, title, children, onOk, onCancel, okText, okButtonProps }) => (open ? h("section", null, title, children,
	h("button", { onClick: onCancel }, "Cancel"), h("button", { onClick: onOk, disabled: Boolean(okButtonProps?.disabled) }, okText)) : null);
Modal.useModal = () => [{ confirm: question => questions.push(question) }, null];
export const ReactFlow = props => { Object.assign(canvas, props); return h("main", null, props.children); };
export const useNodesState = initial => [...useState(initial), () => {}], useEdgesState = useNodesState;
export const MarkerType = { ArrowClosed: "arrowclosed" }, ConnectionMode = { Strict: "strict" };
`;

/** Every other name that the page imports from a library draws nothing. */
async function standIns() {
	const names = new Set();
	for (const file of await fs.readdir(path.join(root, "web"), { recursive: true })) {
		if (!/\.tsx?$/.test(file)) continue;
		const source = await fs.readFile(path.join(root, "web", file), "utf8");
		for (const [, imported, library] of source.matchAll(/^import \{([^}]+)\} from "([^"]+)";/gm)) {
			if (LIBRARIES.includes(library)) for (const name of imported.split(",")) if (name.trim()) names.add(name.trim().split(" ")[0]);
		}
	}
	const rest = [...names].filter(name => !new RegExp(`\\b${name} =`).test(STAND_INS) && !STAND_INS.includes(`{ ${name} }`));
	return `${STAND_INS}export const ${rest.map(name => `${name} = () => null`).join(", ")};`;
}

/** With `libraries` the real component libraries are used. They need a real browser, so only `render` works then. */
async function startPage({ libraries = false } = {}) {
	const { createServer } = await import("vite");
	const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "se-page-"));
	const modules = { "@clusterio/web_ui": `import { createContext } from "react"; export const account = {}, useAccount = () => account, useDefaultModPack = () => undefined, useModPacks = () => [new Map()],
		useExportPrototypeMetadata = () => undefined, FactorioIcon = () => null, ControlContext = createContext({}), PageHeader = () => null, PageLayout = () => null;` };
	if (!libraries) { const code = await standIns(); for (const library of LIBRARIES) modules[library] = code; }
	const vite = await createServer({ root, configFile: false, logLevel: "error", appType: "custom", cacheDir,
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true }, ssr: { noExternal: Object.keys(modules) },
		plugins: [{ name: "stand-ins", enforce: "pre",
			// One module for all libraries, so that every component writes into the same lists.
			resolveId: id => (id in modules ? (LIBRARIES.includes(id) ? "\0libraries" : `\0${id}`) : null),
			load: id => (id === "\0libraries" ? modules.antd : id.startsWith("\0") ? modules[id.slice(1)] ?? null : null) }] });
	return {
		load: file => vite.ssrLoadModule(file),
		/** The text of one component as it is drawn first. */
		async render(file, props) {
			const { createElement } = await import("react");
			const { renderToStaticMarkup } = await import("react-dom/server");
			const html = renderToStaticMarkup(createElement((await vite.ssrLoadModule(file)).default, props));
			assert.ok(html.length > 50, "nothing was rendered");
			return html.replaceAll(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replaceAll(/\s+/g, " ");
		},
		/** The connection of the page to a controller of controller-harness.cjs. Each message becomes text and back, as on the real connection. */
		async connect(t, controller) {
			installBrowser();
			const handlers = new Map(), listeners = new Map(), wire = value => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
			const connector = { connected: true, on: (event, listener) => listeners.set(event, listener) };
			controller.plugin.controller.wsServer.controlConnections.set(1, { user: { checkPermission() {} },
				send: event => { void handlers.get(event.constructor.name)(wire(event)); } });
			const { default: fromContext } = await vite.ssrLoadModule("/web/index.tsx");
			const plugin = await fromContext({ plugin: { name: "surface_export" }, control: { connector, hooks: { pages: { attach() {} } },
				handle: (Event, handler) => handlers.set(Event.name, handler),
				send: async message => wire(await controller.request(messages[message.constructor.name].fromJSON(wire(message)))) } });
			t.after(() => { connector.connected = false; listeners.get("close")(); });
			plugin.onUpdate(() => {});
			await plugin.syncAndReport();
			assert.equal(plugin.getState().liveStatus, "live");
			return plugin;
		},
		close: async () => { await vite.close(); await fs.rm(cacheDir, { recursive: true, force: true }); },
		/** Shows one component and lets a test use it as a person does. `may` says which permissions that person has. */
		async open(t, file, props, { may = () => true, control } = {}) {
			installBrowser();
			(await vite.ssrLoadModule("@clusterio/web_ui")).account.hasPermission = may;
			const { act, createElement } = await import("react");
			const { createRoot } = await import("react-dom/client");
			const { said, questions, canvas } = await vite.ssrLoadModule("antd");
			said.length = questions.length = 0;
			const Component = (await vite.ssrLoadModule(file)).default;
			const { ControlContext } = await vite.ssrLoadModule("@clusterio/web_ui");
			const render = values => createElement(ControlContext.Provider, { value: control }, createElement(Component, values));
			const container = document.createElement("div");
			const app = createRoot(container);
			const settle = work => act(async () => { await work?.(); await new Promise(resolve => setImmediate(resolve)); });
			await settle(() => app.render(render(props)));
			t.after(() => act(async () => app.unmount()));
			const clean = text => text.replaceAll(/\s+/g, " ").trim();
			// Compare an element only as present or missing. A failed comparison of the element itself prints the whole tree and takes all memory.
			const button = label => container.all().find(node => node.nodeName === "BUTTON" && clean(node.textContent) === label);
			return {
				said, questions, canvas, settle, button,
				text: () => clean(container.textContent),
				find: test => container.all().find(node => node.nodeType === 1 && test(node.props, node)),
				/** The person opens another page. */
				leave: () => settle(() => app.unmount()),
				update: next => settle(() => app.render(render({ ...props, ...next }))),
				click: async label => {
					const found = button(label);
					assert.ok(found, `there is no button "${label}" in: ${clean(container.textContent)}`);
					assert.equal(found.props.disabled, false, `the button "${label}" is disabled`);
					await settle(() => found.props.onClick());
				},
			};
		},
	};
}

module.exports = { startPage };
