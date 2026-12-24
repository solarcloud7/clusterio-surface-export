// requires: a reachable Clusterio controller container and one instance assigned to each seeded host
// produces: bounded CLI/RCON responses without retries, addressed by the instance ID assigned to each host
//           (or, through luaById, by an explicit instance id that is never read as a host number),
//           and each instance's host data directory matched by instance.id; ctlAsync is ctl for reads that run side
//           by side, with a shorter limit, so one silent server does not hold back the rest; a failed command, and a
//           clusterioctl command that exits 0 with only a message on stderr, throws an Error whose message names the
//           command and one reason, never the docker command line, and that carries no raw output
// does not: grant platform ownership, manage Docker resource lifecycles, or address instances by seed name
import { execFile, spawnSync } from "node:child_process";
import { constants } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { createInstanceResolver, INSTANCE_DIRS_SCRIPT } from "./cluster-instances.mjs";
import { redactDiagnostic } from "./diagnostics.mjs";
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

// Lines a person can use: no colours, stack traces, notices and warnings of npm and Node, or the version that ends a Node crash.
const printedLines = text => stripVTControlCharacters(String(text ?? "")).split(/\r?\n/).map(line => line.trim())
	.filter(line => line && !/^(?:at |[+|]|npm (?:notice|warn)|\(node:\d+\)|\(Use `node |Node\.js v\d)/.test(line));

// clusterioctl can print its help or log an error and still exit 0. A caller that needs an answer must not take that for silence.
const onlyMessage = ({ needsAnswer }, stdout, stderr) => needsAnswer && !stdout.trim() && printedLines(stderr).length > 0;

// execFileSync's contract, which drops the stderr of a child that exits 0.
export function execFileBlocking(program, args, options) {
	const { error, status, signal, stdout, stderr } = spawnSync(program, args, options);
	if (error || status !== 0 || onlyMessage(options, stdout, stderr)) throw Object.assign(error ?? new Error(), { status, signal, stdout, stderr });
	return stdout;
}

// The same contract, but the caller is not blocked: options.input goes to stdin and stdout is the result.
export const execFileAsync = (program, args, options) => new Promise((resolve, reject) => {
	const child = execFile(program, args, options, (error, stdout, stderr) => {
		if (error) reject(Object.assign(error, { stdout, stderr }));
		else if (onlyMessage(options, stdout, stderr)) reject(Object.assign(new Error(), { status: 0, stdout, stderr }));
		else resolve(stdout);
	});
	child.stdin.on("error", () => {}); // A child that ends without reading its input says why through its exit.
	child.stdin.end(options.input);
});

// clusterioctl tags its errors and may add a stack. A Node crash and npm give the reason first and details after it; the
// argument parser of clusterioctl prints the usage first and the reason last. With all, untagged text is kept whole.
function printedReason(text, all = false) {
	const lines = printedLines(text);
	const tagged = lines.findIndex(line => /^\[(?:error|fatal)\]/.test(line));
	const raised = lines.find(line => /^(?:\w*Error\b|npm error (?!code|syscall|path|dest|errno|A complete log))/.test(line));
	const said = (tagged >= 0 ? lines.slice(tagged) : all ? lines : raised ? [raised] : lines.slice(-1)).join(" ").replace(/\s+/g, " ").replace(/\[(?:error|fatal)\] ?/g, "");
	return redactDiagnostic(said.replace(/\{.*controller_token.*\}/g, "[control config]")).slice(0, 500);
}

// Node reports a time limit as ETIMEDOUT (sync) or killed (async). A child stopped from outside exits with 128 + signal on Windows.
export function failureReason({ code, status, signal, killed, stdout, stderr }, { timeout, maxBuffer } = {}) {
	const exit = status ?? code;
	const stoppedBy = signal ?? Object.entries(constants.signals).find(([, number]) => number === exit - 128)?.[0];
	const said = printedReason(stderr, exit === 0);
	const interrupted = killed || code === "ETIMEDOUT" ? `no answer within ${timeout / 1000} s`
		: code === "ENOBUFS" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `the answer was longer than ${maxBuffer} bytes`
		: typeof code === "string" ? `docker could not be started: ${code === "ENOENT" ? "it is not installed or not on the PATH" : code}`
		: stoppedBy ? `stopped by signal ${stoppedBy} before it answered` : null;
	if (interrupted) return interrupted + (said && `; it had printed: ${said}`);
	if (exit === 0) return `exited with code 0 without a result; it had printed: ${said}`;
	return said || `exited with code ${exit} and printed ${printedReason(stdout) || "nothing"}`;
}

// What a tool prints when it stops: the context, the reason, and the exit code for its caller.
export function report(stream, context, error, code) {
	stream.write(`${context}${error.message}\n`);
	return code;
}

// The raw output stays behind: it can hold the control config, and callers print what they find on an error.
function namedFailure(error, name, options) {
	if (!(error instanceof Error) || !("status" in error || "cmd" in error)) return error;
	const { code, status, signal } = error;
	return Object.assign(new Error(`${name}: ${failureReason(error, options)}`), { code, status, signal });
}

export function createClusterTransport({ controller = CONTROLLER, config = CTL_CONFIG, hosts = HOSTS,
	exec = execFileBlocking, execAsync = execFileAsync, dockerTimeoutMs = 60_000, requestTimeoutMs = 180_000, readTimeoutMs = 60_000,
	maxBufferBytes = 32 * 1024 * 1024, instances } = {}) {
	const settings = options => ({ encoding: "utf8", timeout: dockerTimeoutMs, stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: maxBufferBytes, ...options });
	const docker = (args, options, name = args[0] === "exec" ? `container ${args[1]}` : `docker ${args[0]}`) => {
		const all = settings(options);
		try { return exec("docker", args, all); }
		catch (error) { throw namedFailure(error, name, all); }
	};
	const ctlArgs = args => ["exec", controller, "/clusterio/node_modules/.bin/clusterioctl",
		"--log-level", "error", "--config", config, ...args];
	const ctlName = args => {
		const end = args.findIndex(arg => String(arg).startsWith("-"));
		return ["clusterioctl", ...args.slice(0, end < 0 ? 3 : Math.min(end, 3))].join(" ");
	};
	const request = (args, options) => docker(ctlArgs(args), { timeout: requestTimeoutMs, needsAnswer: true, ...options }, ctlName(args));
	const ctl = (...args) => request(args);
	const ctlAsync = async (...args) => {
		const all = settings({ timeout: readTimeoutMs, needsAnswer: true });
		try { return await execAsync("docker", ctlArgs(args), all); }
		catch (error) { throw namedFailure(error, ctlName(args), all); }
	};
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
	const instanceIds = () => Object.fromEntries(Object.keys(hosts).map(host => [host, locate(host).id]));
	return { docker, ctl, ctlAsync, rcon, lua, luaById, locate, instance, instanceName, instanceDir, instanceIds, sleep };
}

export const developmentCluster = createClusterTransport();
