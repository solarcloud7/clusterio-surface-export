#!/usr/bin/env node
// requires: Docker with the development controller container; for --cluster <name> other than dev, an entry in tools/clusterio/remote-clusters.local.json
// produces: clusterioctl output from the development cluster or a named remote cluster, or one line that says a command printed nothing, why it failed or why nothing was sent; exit 0, 1 when the command failed or gave only a message on stderr, 2 when it was refused, 3 when send-rcon got an empty reply
// does not: take an empty RCON reply as success, accept --output with send-rcon, send a slash command that Git Bash rewrote to a Windows path, run a command outside the read-only list unless --write is given, accept clusterioctl global options, run config or plugin commands against a remote cluster, print tokens, or bypass the controller's own permissions; note that instance config list can show game settings such as a server password
import url from "node:url";
import { report } from "../shared/cluster-transport.mjs";
import { DEVELOPMENT, withCluster } from "../shared/remote-cluster.mjs";

const READ_ONLY = [
	["instance", "list"],
	["instance", "config", "list"],
	["instance", "save", "list"],
	["host", "list"],
	["host", "config", "list"],
	["mod-pack", "list"],
	["mod-pack", "show"],
	["mod", "list"],
	["mod", "show"],
	["controller", "config", "list"],
	["user", "list"],
	["user", "show"],
	["role", "list"],
	["surface-export", "gateways"],
	["surface-export", "list"],
	["surface-export", "list-transfers"],
	["surface-export", "conflicts"],
	["cluster-pause", "status"],
];

const LOCAL_ONLY = new Set(["config", "plugin"]);
const GLOBAL_OPTIONS = ["--config", "--plugin-list", "--log-level", "--bypass-lock-file"];
export const EXIT_EMPTY_REPLY = 3;

// Git Bash turns /lock-status into C:/Program Files/Git/lock-status, and a lone /h into H:/. Text that also has a URL becomes
// a list of paths: C:\Program Files\Git\shout see https;\example.com.
const GIT_ROOT = /^[A-Z]:[\\/](?:(?:Program Files(?: \(x86\))?|Users[\\/][^\\/]+[\\/](?:AppData[\\/]Local[\\/]Programs|scoop[\\/]apps))[\\/])?(?:Portable)?Git[\\/]/i;
const DRIVE_ROOT = /^([A-Z]):\/$/i;

const isRcon = args => args[0] === "instance" && args[1] === "send-rcon";

export function isReadOnly(args) {
	return READ_ONLY.some(prefix => prefix.every((word, index) => args[index] === word));
}

export function refusal(cluster, args) {
	const option = args.find(arg => GLOBAL_OPTIONS.some(name => arg === name || arg.startsWith(`${name}=`)));
	if (option) return `Refusing ${option.split("=")[0]}: the wrapper sets clusterioctl's global options itself.`;
	if (cluster !== DEVELOPMENT && LOCAL_ONLY.has(args[0])) {
		return `Refusing "${args[0]}" on ${cluster}: it runs against the temporary control config and would print or change the remote token.`;
	}
	if (isRcon(args) && args.some(arg => /^--output(?:=|$)/.test(arg))) {
		return "Refusing --output with send-rcon, nothing was sent: the reply is printed as it is, and --output would make an empty reply look like an answer.";
	}
	const rewritten = isRcon(args) && args.slice(2).find(arg => GIT_ROOT.test(arg) || DRIVE_ROOT.test(arg));
	if (rewritten) {
		const typed = rewritten[2] === "\\" ? "the slash command"
			: `"${rewritten.replace(GIT_ROOT, "/").replace(DRIVE_ROOT, (_, letter) => `/${letter.toLowerCase()}`)}"`;
		return `Nothing was sent to ${args[2]}: Git Bash rewrote ${typed} to "${rewritten}". Repeat the command with MSYS_NO_PATHCONV=1 in front: MSYS_NO_PATHCONV=1 node tools/clusterio/ctl.mjs ...`;
	}
	return null;
}

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, write: false, help: false, args: [] };
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (options.args.length === 0 && arg === "--cluster") options.cluster = argv[++index];
		else if (options.args.length === 0 && arg.startsWith("--cluster=")) options.cluster = arg.slice("--cluster=".length);
		else if (options.args.length === 0 && arg === "--write") options.write = true;
		else if (options.args.length === 0 && (arg === "--help" || arg === "-h")) options.help = true;
		else if (options.args.length === 0 && arg.startsWith("-") && !GLOBAL_OPTIONS.includes(arg.split("=")[0])) throw new Error(`unsupported argument: ${arg}`);
		else options.args.push(arg);
	}
	if (!options.cluster || options.cluster.startsWith("-")) throw new Error("--cluster needs a name");
	return options;
}

const USAGE = `usage: node tools/clusterio/ctl.mjs [--cluster dev|<name>] [--write] <clusterioctl arguments>

Runs clusterioctl against the development cluster (default) or a remote cluster listed in
tools/clusterio/remote-clusters.local.json. Without --write only these are allowed:
${READ_ONLY.map(words => `  ${words.join(" ")}`).join("\n")}

Exit 0 when the command succeeded; 1 when it failed, or gave only a message on stderr instead of a result
(its help or an error); 2 when it was refused and nothing was sent;
${EXIT_EMPTY_REPLY} when "instance send-rcon" got an empty reply, which confirms nothing.
In Git Bash put MSYS_NO_PATHCONV=1 before a command that sends a slash command.`;

export async function main(argv, { run = withCluster, out = process.stdout, err = process.stderr } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return report(err, `${USAGE}\n\n`, error, 2); }
	if (options.help || options.args.length === 0) { out.write(`${USAGE}\n`); return options.help ? 0 : 2; }
	const refused = refusal(options.cluster, options.args);
	if (refused) { err.write(`${refused}\n`); return 2; }
	if (!options.write && !isReadOnly(options.args)) {
		err.write(`Refusing "${options.args.slice(0, 3).join(" ")}" without --write: it is not on the read-only list.\n`);
		return 2;
	}
	try {
		const output = await run(options.cluster, transport => transport.ctl(...options.args));
		if (output.trim()) { out.write(output.endsWith("\n") ? output : `${output}\n`); return 0; }
		if (isRcon(options.args)) {
			err.write(`${options.cluster}: instance ${options.args[2]} sent an empty reply. This confirms nothing: chat text and a command that prints nothing get the same reply.\n`);
			return EXIT_EMPTY_REPLY;
		}
		out.write(`${options.cluster}: clusterioctl ${options.args.slice(0, 3).join(" ")} succeeded and printed nothing\n`);
		return 0;
	} catch (error) {
		return report(err, `${options.cluster}: `, error, 1);
	}
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exitCode = await main(process.argv.slice(2));
}
