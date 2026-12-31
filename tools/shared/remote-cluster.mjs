// requires: Docker with the development controller container; tools/clusterio/remote-clusters.local.json naming each remote cluster's controller URL and a control token, token file or copied control config
// produces: a cluster transport whose clusterioctl calls reach the named controller
// does not: print or log the token, echo configuration content in errors, keep it anywhere but the ignored local file and a mode-600 temporary file that one container shell creates and removes when clusterioctl ends, also when this tool was interrupted and at the latest 10 s after its time limit, or authorize state changes
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import url from "node:url";
import { CONTROLLER, createClusterTransport, execFileAsync, execFileBlocking } from "./cluster-transport.mjs";
export { parseInstanceList } from "./cluster-instances.mjs";

const CTL_TOKEN_KEYS = ["ctl.controller_token", "control.controller_token"];
function controllerToken(config) {
	for (const key of CTL_TOKEN_KEYS) {
		const value = config?.[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}
function ctlConfig({ controllerUrl: url, token, maxReconnectDelay = 60 }) {
	return { "ctl.controller_url": url, "ctl.controller_token": token, "ctl.max_reconnect_delay": maxReconnectDelay };
}

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
export const REMOTE_CLUSTERS_FILE = path.resolve(HERE, "../clusterio/remote-clusters.local.json");
export const DEVELOPMENT = "dev";

export function readRemoteCluster(name, { file = REMOTE_CLUSTERS_FILE, read = readFileSync, exists = existsSync } = {}) {
	const shown = path.relative(process.cwd(), file) || file;
	if (!exists(file)) {
		throw new Error(`${shown} is missing. Create it with {"${name}": {"url": "https://controller.example/", "controlConfig": "C:/path/to/config-control.json"}}; it is ignored by git.`);
	}
	let clusters;
	try { clusters = JSON.parse(read(file, "utf8")); }
	catch (error) { throw new Error(`${shown} is not valid JSON`, { cause: error }); }
	const entry = clusters?.[name];
	if (!entry || typeof entry !== "object") {
		throw new Error(`No cluster "${name}" in ${shown}. Known: ${Object.keys(clusters || {}).join(", ") || "none"}`);
	}
	if (typeof entry.url !== "string" || !/^https?:\/\//.test(entry.url)) {
		throw new Error(`Cluster "${name}" needs an http(s) "url" in ${shown}`);
	}
	let token = entry.token;
	if (token === undefined && typeof entry.tokenFile === "string") {
		if (!exists(entry.tokenFile)) throw new Error(`Cluster "${name}" tokenFile does not exist: ${entry.tokenFile}`);
		token = read(entry.tokenFile, "utf8").replace(/^﻿/, "").trim();
	}
	if (token === undefined && typeof entry.controlConfig === "string") {
		if (!exists(entry.controlConfig)) throw new Error(`Cluster "${name}" controlConfig does not exist: ${entry.controlConfig}`);
		let control;
		try { control = JSON.parse(read(entry.controlConfig, "utf8").replace(/^﻿/, "")); }
		catch (error) { throw new Error(`Cluster "${name}" controlConfig is not valid JSON`, { cause: error }); }
		token = controllerToken(control);
	}
	if (typeof token !== "string" || token.length === 0) {
		throw new Error(`Cluster "${name}" needs a "token", "tokenFile" or "controlConfig" in ${shown}`);
	}
	return { url: entry.url, token };
}

export const REMOTE_CONFIG_PLACEHOLDER = "<remote-control-config>";
// Stopping the docker client does not stop this shell. Its own limit, just after the client's, makes it end and remove the file.
export const remoteScript = seconds => "umask 077; f=$(mktemp) || exit 1; trap 'rm -f \"$f\"' EXIT INT TERM HUP; "
	+ `cat > "$f" && timeout -k 5 ${seconds} npx clusterioctl --log-level error --config "$f" "$@"`;

export function remoteExec(exec, controller, config) {
	return (program, args, options) => {
		const configIndex = args.indexOf(REMOTE_CONFIG_PLACEHOLDER);
		if (program !== "docker" || args[0] !== "exec" || configIndex < 0) return exec(program, args, options);
		const rest = args.slice(configIndex + 1);
		return exec("docker", ["exec", "-i", controller, "sh", "-c", remoteScript(Math.ceil(options.timeout / 1000) + 5), "sh", ...rest],
			{ ...options, input: config, stdio: ["pipe", "pipe", "pipe"] });
	};
}

export async function withCluster(name, fn, { exec = execFileBlocking, execAsync = execFileAsync, controller = CONTROLLER, read, ...limits } = {}) {
	if (name === DEVELOPMENT) return await fn(createClusterTransport({ controller, exec, execAsync, ...limits }));
	const { url: controllerUrl, token } = readRemoteCluster(name, read ? { read, exists: () => true } : undefined);
	const config = JSON.stringify(ctlConfig({ controllerUrl, token }));
	return await fn(createClusterTransport({ controller, config: REMOTE_CONFIG_PLACEHOLDER, hosts: {},
		exec: remoteExec(exec, controller, config), execAsync: remoteExec(execAsync, controller, config), ...limits }));
}
