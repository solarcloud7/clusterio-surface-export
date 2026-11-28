// line-stream — run a command and receive its output one bounded line at a time
// requires: an executable and arguments; a callback per line
// produces: lineCollector(onLine, maxChars) — splits chunks into lines, drops any line over maxChars and counts it;
//           streamLines(command, args, onLine, { timeout }) — the exit status and signal, the count of dropped lines,
//           `error` when the command timed out or could not start, and `failure`, which is that error or the
//           non-zero exit, undefined when the command exited 0
// does not: buffer the whole output, retry, interpret lines, or pass arguments through a shell
import { spawn } from "node:child_process";

export function lineCollector(onLine, maxChars = 64 * 1024) {
	let partial = "", oversized = false, dropped = 0;
	return {
		push(chunk) {
			let start = 0;
			while (start < chunk.length) {
				const newline = chunk.indexOf("\n", start);
				const end = newline === -1 ? chunk.length : newline;
				if (!oversized) {
					if (partial.length + end - start > maxChars) { partial = ""; oversized = true; }
					else partial += chunk.slice(start, end);
				}
				if (newline === -1) break;
				if (oversized) dropped++;
				else onLine(partial.replace(/\r$/, ""));
				partial = ""; oversized = false; start = newline + 1;
			}
		},
		finish() {
			if (oversized) dropped++;
			else if (partial) onLine(partial.replace(/\r$/, ""));
			partial = ""; oversized = false;
			return dropped;
		},
	};
}

export async function streamLines(command, args, onLine, { timeout = 30_000, spawnProcess = spawn } = {}) {
	const stdout = lineCollector(onLine), stderr = lineCollector(onLine);
	const child = spawnProcess(command, args, { stdio: ["ignore", "pipe", "pipe"] });
	let timedOut = false, startError;
	const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeout);
	timer.unref();
	child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
	child.stdout.on("data", chunk => stdout.push(chunk));
	child.stderr.on("data", chunk => stderr.push(chunk));
	child.on("error", cause => { startError = cause.message; });
	const result = await new Promise(resolve => child.on("close", (status, signal) => {
		clearTimeout(timer);
		resolve({ status, signal });
	}));
	const dropped = stdout.finish() + stderr.finish();
	const error = timedOut ? `timed out after ${timeout} ms` : startError;
	const failure = error ?? (result.status === 0 ? undefined : result.signal ? `terminated (${result.signal})` : `exited ${result.status}`);
	return { ...result, dropped, error, failure };
}
