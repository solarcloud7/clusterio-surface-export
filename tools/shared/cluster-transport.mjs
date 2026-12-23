// requires: a reachable Clusterio controller container and one instance assigned to each seeded host
// produces: bounded CLI/RCON responses without retries, addressed by the instance ID assigned to each host
//           (or, through luaById, by an explicit instance id that is never read as a host number),
//           and each instance's host data directory matched by instance.id
// does not: grant platform ownership, manage Docker resource lifecycles, or address instances by seed name
import { execFileSync } from "node:child_process";
import { createInstanceResolver, INSTANCE_DIRS_SCRIPT } from "./cluster-instances.mjs";
import { seededHosts } from "./seeded-instances.mjs";

const project = process.env.SX_GALLERY_PROJECT;
if (project !== undefined && !/^sx-gallery-[a-f0-9]{16}$/.test(project)) {
	throw new Error("Invalid disposable Gallery project");
}
export const CONTROLLER = (project ?? "surface-export") + "-controller";
export const CTL_CONFIG = "/clusterio/tokens/config-control.json";
export const HOSTS = seededHosts();
if (project) {
	for (const host of Object.values(HOSTS)) host.container = project + "-host-" + host.hostNumber;
}
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const lastLine = value => String(value).split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) || "";

export function createClusterTransport({ controller = CONTROLLER, config = CTL_CONFIG, hosts = HOSTS,
	exec = execFileSync, dockerTimeoutMs = 60_000, requestTimeoutMs = 180_000,
	maxBufferBytes = 32 * 1024 * 1024, instances } = {}) {
	const docker = (args, options = {}) => exec("docker", args, {
		encoding: "utf8", timeout: dockerTimeoutMs, stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: maxBufferBytes, ...options,
	});
	const request = (args, options = {}) => docker(["exec", controller, "/clusterio/node_modules/.bin/clusterioctl",
		"--log-level", "error", "--config", config, ...args], { timeout: requestTimeoutMs, ...options });
	const ctl = (...args) => request(args);
	const resolver = instances ?? createInstanceResolver({ hosts, list: () => ctl("instance", "list", "--output", "json"),
		hostList: () => ctl("host", "list", "--output", "json"),
		readDirs: container => docker(["exec", container, "sh", "-c", INSTANCE_DIRS_SCRIPT]) });
	const locate = (host, { override } = {}) => {
		if (override !== undefined && override !== null && override !== "") return resolver.byNameOrId(override);
		if (Object.hasOwn(hosts, host)) return resolver.forHost(Number(host));
		throw new Error(`Unknown host ${host}`);
	};
	const instance = host => {
		if (Object.hasOwn(hosts, host)) return String(locate(host).id);
		if (typeof host === "string" && host.length) return host;
		throw new Error(`Unknown host ${host}`);
	};
	const instanceName = host => locate(host).name;
	const instanceDir = host => resolver.dataDir(typeof host === "object" ? host : locate(host));
	const sendRcon = (target, command, options) => request(["instance", "send-rcon", target, command], options).trim();
	const rcon = (host, command, options) => sendRcon(instance(host), command, options);
	const luaAt = (target, body, options) => {
		const command = `/sc local ok,result=pcall(function() ${body} end); `
			+ "if ok then rcon.print(helpers.table_to_json(result)) else rcon.print(helpers.table_to_json({success=false,error=tostring(result)})) end";
		const raw = lastLine(sendRcon(target, command, options));
		try { return JSON.parse(raw); }
		catch (error) { throw new Error(`Invalid Lua JSON from ${target}: ${raw.slice(0, 500)} (${error.message})`); }
	};
	const lua = (host, body, options) => luaAt(instance(host), body, options);
	const luaById = (id, body, options) => {
		if (!/^\d+$/.test(String(id))) throw new Error(`Not an instance id: ${id}`);
		return luaAt(String(id), body, options);
	};
	const luaTable = (host, body, options) => lua(host, `local out={} local function apply() ${body} end apply() return out`, options);
	const instanceIds = () => Object.fromEntries(Object.keys(hosts).map(host => [host, locate(host).id]));
	return { docker, ctl, rcon, lua, luaById, luaTable, locate, instance, instanceName, instanceDir, instanceIds, sleep };
}

export const developmentCluster = createClusterTransport();
