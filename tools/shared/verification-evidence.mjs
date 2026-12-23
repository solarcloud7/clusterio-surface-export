import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, lstatSync, readlinkSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import { runCommand } from "./command-evidence.mjs";

export const contract = { requires: ["canonical checkout"],
  produces: ["source identity"], "does not": ["certify test results", "inspect the live deployment"] };
const digest = value => createHash("sha256").update(value).digest("hex");

export function sourceFiles(root, command = runCommand) {
  const files = command("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 }).stdout;
  return [...new Set(files.split("\0").filter(Boolean))].sort();
}

export function sourceIdentity(root, command = runCommand) {
  const git = args => command("git", args, { cwd: root, maxBuffer: 16 * 1024 * 1024 }).stdout;
  const head = git(["rev-parse", "HEAD"]).trim();
  assert.match(head, /^[a-f0-9]{40}$/);
  const files = sourceFiles(root, command);
  const hash = createHash("sha256");
  for (const file of files) {
    const path = resolve(root, file), local = relative(root, path);
    assert.ok(local && !isAbsolute(local) && local !== ".." && !local.startsWith("..\\") && !local.startsWith("../"));
    let value;
    try {
      const stat = lstatSync(path);
      assert.ok(stat.isFile() || stat.isSymbolicLink(), `Unsupported source entry ${file}`);
      value = stat.isSymbolicLink() ? "link:" + readlinkSync(path) : digest(readFileSync(path));
    } catch (error) {
      // Git lists a deleted file until the deletion is committed. Counting it would change the identity then.
      if (error.code === "ENOENT") continue;
      throw error;
    }
    hash.update(file + "\0" + value + "\0");
  }
  return { head, sourceSha256: hash.digest("hex"), fileCount: files.length,
    dirty: Boolean(git(["status", "--porcelain", "--untracked-files=normal"]).trim()) };
}
