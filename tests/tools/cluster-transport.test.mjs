import test from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { createClusterTransport, developmentCluster, execFileAsync, execFileBlocking, failureReason } from "../../tools/shared/cluster-transport.mjs";
import { withCluster } from "../../tools/shared/remote-cluster.mjs";
import { createBatchLifecycle } from "../lab-gallery/batch-lifecycle.mjs";

const HOSTS = JSON.stringify([{ name: "clusterio-host-1", id: 379776037 }, { name: "clusterio-host-2", id: 814790840 }]);
const LIST = JSON.stringify([{ name: "Dev One", id: 836570928, assignedHost: 379776037, gamePort: 34100, status: "running" },
	{ name: "Dev Two", id: 902099405, assignedHost: 814790840, gamePort: 34200, status: "stopped" }]);
const listed = (args, what) => args.slice(-4).join(" ") === `${what} list --output json`;
const pinned = (id, name) => ({ forHost: host => ({ id, name, host, container: `surface-export-host-${host}` }),
	byNameOrId: () => { throw new Error("no override expected"); }, dataDir: () => `/clusterio/data/instances/${name}` });

test("the Gallery reaches its servers only through the transport that names its private containers", () => {
	const lifecycle = createBatchLifecycle();
	for (const method of ["docker", "rcon", "lua", "instanceIds"]) assert.equal(lifecycle[method], developmentCluster[method]);
});

test("transport honors target, request timeout and output bounds without shell interpolation", () => {
	const calls = [];
	const transport = createClusterTransport({ controller: "isolated-controller", config: "/private/control.json",
		hosts: { 1: { instance: "seed-name" } }, instances: pinned(4242, "isolated-world"),
		requestTimeoutMs: 240_000, maxBufferBytes: 64 * 1024 * 1024,
		exec: (...args) => { calls.push(args); return 'log\n{"success":true,"count":2}\n'; } });
	assert.deepEqual(transport.lua(1, "return {success=true,count=2}"), { success: true, count: 2 });
	const [program, args, options] = calls[0];
	assert.equal(program, "docker");
	assert.deepEqual(args.slice(0, -1), ["exec", "isolated-controller", "/clusterio/node_modules/.bin/clusterioctl", "--log-level", "error",
		"--config", "/private/control.json", "instance", "send-rcon", "4242"]);
	assert.equal(options.timeout, 240_000);
	assert.equal(options.maxBuffer, 64 * 1024 * 1024);
	assert.equal(options.shell, undefined);
	transport.rcon("gallery", "a 'quoted' command", { timeout: 321 });
	assert.equal(calls[1][1].at(-1), "a 'quoted' command");
	assert.equal(calls[1][2].timeout, 321);
	assert.throws(() => transport.lua(99, "return {}"), /Unknown host/);
});

test("invalid JSON and transport exceptions never produce a successful result or retry", () => {
	let calls = 0;
	const error = new Error("lost reply");
	const transport = createClusterTransport({ exec: () => { calls++; throw error; } });
	assert.throws(() => transport.lua(1, "return {}"), e => e === error);
	assert.equal(calls, 1);
	assert.throws(() => createClusterTransport({ instances: pinned(1, "a"), exec: () => "missing output" }).lua(1, "return {}"), /Invalid Lua JSON/);
	assert.deepEqual(createClusterTransport({ instances: pinned(1, "a"), exec: () => '{"success":false,"error":"rejected"}' }).lua(1, "return {}"),
		{ success: false, error: "rejected" });
});

test("the blocking and the parallel call give the same reason for every way a real child can fail", async () => {
	const script = {
		"exited with code 0 without a result; it had printed: configuration refused": "console.error('[error] configuration refused')",
		"exited with code 7 and printed nothing": "process.exitCode = 7",
		"exited with code 7 and printed a last line": "console.log('a first line\\na last line'); process.exitCode = 7",
		"No instance named Nope": "console.error('[error] Error running command: No instance named Nope'); process.exitCode = 1",
		"no answer within 0.4 s": "setInterval(() => {}, 1000)",
		"stopped by signal SIGKILL before it answered": process.platform === "win32" ? "process.exit(137)" : "process.kill(process.pid, 'SIGKILL')",
		"the answer was longer than 1000 bytes": "process.stdout.write('x'.repeat(5000))",
		"docker could not be started: it is not installed or not on the PATH": null,
	};
	for (const [reason, code] of Object.entries(script)) {
		const child = run => (_, args, options) => run(code === null ? "no-such-docker-command" : process.execPath, code === null ? [] : ["-e", code], options);
		const limit = reason.startsWith("no answer") ? 400 : 60_000;
		const transport = createClusterTransport({ exec: child(execFileBlocking), execAsync: child(execFileAsync), requestTimeoutMs: limit, readTimeoutMs: limit, maxBufferBytes: 1000 });
		const args = ["instance", "send-rcon", "Dev One", "/sc rcon.print(1)"];
		const message = error => {
			assert.equal(error.message, `clusterioctl instance send-rcon Dev One: ${reason.startsWith("No instance") ? "Error running command: " : ""}${reason}`);
			assert.doesNotMatch(JSON.stringify(Object.entries(error)) + error.stack, /Command failed|\/sc|node\.exe|spawnargs/, "nothing on the error carries the command line");
			return true;
		};
		assert.throws(() => transport.ctl(...args), message);
		await assert.rejects(transport.ctlAsync(...args), message);
	}
	const missing = createClusterTransport({ exec: (_, args, options) => execFileBlocking("no-such-docker-command", args, options) });
	assert.throws(() => missing.docker(["exec", "host-1", "sh", "-c", "a script"]), /^Error: container host-1: docker could not be started/);
	assert.throws(() => missing.docker(["inspect", "host-1"]), /^Error: docker inspect: docker could not be started/);
	const copied = createClusterTransport({ exec: (_, args, options) => execFileBlocking(process.execPath, ["-e", "console.error('Successfully copied 2kB')"], options) });
	assert.equal(copied.docker(["cp", "host-1:/a", "b"]), "", "docker itself reports success on stderr");
});

test("a control config that a failed command prints is nowhere on the error, whatever field a caller shows", async () => {
	const token = "secret-token-value";
	const echo = run => (_, args, options) => run(process.execPath, ["-e", "process.stdin.on('data', d => { process.stdout.write(d); process.stderr.write(d); }).on('end', () => { process.exitCode = 1; })"], options);
	const read = () => JSON.stringify({ x: { url: "https://controller.example/", token } });
	for (const method of ["ctl", "ctlAsync"]) {
		await assert.rejects(withCluster("x", async transport => transport[method]("instance", "list"), { exec: echo(execFileBlocking), execAsync: echo(execFileAsync), read }), error => {
			assert.equal(error.message, "clusterioctl instance list: [control config]");
			assert.ok(!inspect(error, { showHidden: true, depth: null }).includes(token));
			return true;
		});
	}
});

test("the reason is the line a person can act on, taken from what clusterioctl really prints", () => {
	const reason = stderr => failureReason({ status: 1, stderr, stdout: "" });
	assert.equal(reason("[\u001b[31m\u001b[1merror\u001b[22m\u001b[39m] Error running command: No instance named NoSuchInstance\n"), "Error running command: No instance named NoSuchInstance");
	assert.equal(reason("clusterioctl instance list\n\nOptions:\n  --help  Show help  [boolean]\n\nUnknown argument: bogus\n"), "Unknown argument: bogus");
	assert.equal(reason("[error] Error sending request:\nRequestError: Instance is not running\n    at Link.send (link.js:1:2)\nnpm notice New version of npm available\n"),
		"Error sending request: RequestError: Instance is not running");
	assert.equal(reason("[error] \n+----+\n| Unable to to start clusterioctl |\n+----+\nError: Invalid token\n    at x (y.js:1)\n"), "Error: Invalid token");
	assert.equal(reason("node:internal/modules/package_json_reader:301\n  throw new ERR_MODULE_NOT_FOUND(packageName, fileURLToPath(base), null);\n        ^\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'x' imported from /clusterio/index.js\n    at x (y.js:1) {\n  code: 'ERR_MODULE_NOT_FOUND'\n}\n\nNode.js v24.24.0\n"),
		"Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x' imported from /clusterio/index.js");
	assert.equal(reason("npm error could not determine executable to run\nnpm error A complete log of this run can be found in: /root/.npm/_logs/x-debug-0.log\n"), "npm error could not determine executable to run");
	assert.equal(reason("npm error code ENOENT\nnpm error syscall open\nnpm error path /x/package.json\nnpm error errno -2\nnpm error enoent Could not read package.json\nnpm error A complete log of this run can be found in: /x.log\n"), "npm error enoent Could not read package.json");
	assert.equal(reason('controller_token="hunter2" was refused'), 'controller_token="[REDACTED]" was refused');
	assert.equal(failureReason({ code: null, killed: true, stderr: "still connecting\n" }, { timeout: 60_000 }), "no answer within 60 s; it had printed: still connecting");
});

test("instances resolve by assigned host, not by seed name, and the list is read once", () => {
	const calls = [];
	const transport = createClusterTransport({ hosts: { 1: { instance: "clusterio-host-1-instance-1" }, 2: { instance: "clusterio-host-2-instance-1" } },
		exec: (program, args) => {
			calls.push(args);
			if (listed(args, "instance")) return LIST;
			if (listed(args, "host")) return HOSTS;
			if (args[1] === "surface-export-host-2") return "/clusterio/data/instances/clusterio-host-2-instance-1/instance.json\t{\"instance.id\": 902099405}\n";
			return "ok";
		} });
	assert.deepEqual(transport.instanceIds(), { 1: 836570928, 2: 902099405 });
	assert.equal(transport.instanceName(2), "Dev Two");
	assert.equal(transport.instanceDir(2), "/clusterio/data/instances/clusterio-host-2-instance-1");
	assert.equal(transport.rcon(1, "/c 1"), "ok");
	assert.deepEqual(calls.at(-1).slice(-3), ["send-rcon", "836570928", "/c 1"]);
	assert.deepEqual(transport.locate(1, { override: "Dev Two" }), { id: 902099405, name: "Dev Two", host: 2, container: "surface-export-host-2" });
	assert.deepEqual(["instance", "host"].map(what => calls.filter(args => listed(args, what)).length), [1, 1]);
	assert.throws(() => transport.lua(3, "return {}"), /Unknown host 3/);
	assert.throws(() => createClusterTransport({ exec: () => "Error: not connected" }).instanceIds(), /returned no JSON array.*not connected/);
});
