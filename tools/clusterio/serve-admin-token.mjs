#!/usr/bin/env node
// requires: Docker and the running surface-export-controller container whose /clusterio/tokens/config-control.json holds a controller token; optional --origin (default http://localhost:8080) and --timeout in seconds (default 60, at most 600)
// produces: a single-use http://127.0.0.1:<port>/<nonce> URL on stdout that answers one GET with the token, with CORS for the origin, then exits 0; exit 3 when nobody fetches it before the timeout
// does not: print the token, serve it twice or on a non-loopback address, or check that the token is accepted

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { controllerToken, CTL_TOKEN_KEYS } from "../shared/ctl-config.mjs";

const CONTAINER = "surface-export-controller";
const TOKEN_PATH = "/clusterio/tokens/config-control.json";

function arg(name, fallback) {
	const i = process.argv.indexOf(`--${name}`);
	return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const origin = arg("origin", "http://localhost:8080");
const timeoutS = Number(arg("timeout", "60"));
if (!Number.isFinite(timeoutS) || timeoutS <= 0 || timeoutS > 600) {
	console.error("--timeout must be a positive number of seconds, <= 600");
	process.exit(2);
}

let token;
try {
	const raw = execFileSync("docker", ["exec", CONTAINER, "cat", TOKEN_PATH],
		{ encoding: "utf8", timeout: 30_000 });
	const parsed = JSON.parse(raw);
	token = controllerToken(parsed);
} catch (err) {
	console.error(`Could not read the admin token from ${CONTAINER}:${TOKEN_PATH} — ${err.message}`);
	console.error("Is the cluster up? (docker ps --filter name=surface-export)");
	process.exit(1);
}
if (typeof token !== "string" || token.length === 0) {
	console.error(`${TOKEN_PATH} has no usable ${CTL_TOKEN_KEYS.join(" or ")} — refusing to serve an empty token.`);
	process.exit(1);
}

const nonce = randomBytes(16).toString("hex");
let served = false;

const server = createServer((req, res) => {
	if (req.method === "OPTIONS") {
		res.writeHead(204, {
			"Access-Control-Allow-Origin": origin,
			"Access-Control-Allow-Methods": "GET, OPTIONS",
			"Access-Control-Max-Age": "60",
		});
		res.end();
		return;
	}

	if (req.method !== "GET" || req.url !== `/${nonce}`) {
		res.writeHead(404, { "Content-Type": "text/plain" });
		res.end("not found\n");
		return;
	}

	if (served) {
		res.writeHead(410, { "Content-Type": "text/plain" });
		res.end("already served\n");
		return;
	}
	served = true;

	res.writeHead(200, {
		"Content-Type": "text/plain",
		"Access-Control-Allow-Origin": origin,
		"Cache-Control": "no-store",
	});
	res.end(token);

	res.on("finish", () => {
		console.error(`served token (${token.length} chars) to ${origin} — shutting down`);
		clearTimeout(deadline);
		server.close(() => process.exit(0));
	});
});

const deadline = setTimeout(() => {
	console.error(`timed out after ${timeoutS}s without being fetched — shutting down`);
	server.close(() => process.exit(3));
}, timeoutS * 1000);

server.listen(0, "127.0.0.1", () => {
	const { port } = server.address();
	console.log(`http://127.0.0.1:${port}/${nonce}`);
	console.error(`one-shot token relay listening on 127.0.0.1:${port}, expires in ${timeoutS}s`);
});
