#!/usr/bin/env node

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import luaparse from "./vendor/luaparse.cjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MODULE_DIR = join(SCRIPT_DIR, "..", "module");
const REPO_ROOT = join(SCRIPT_DIR, "..", "..", "..", "..", "..");

const MARK_RE = /intentional probe|failure expected|pcall:allow/i;
const CALLS = new Set(["CallExpression", "TableCallExpression", "StringCallExpression"]);

function luaFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...luaFiles(p));
    else if (name.endsWith(".lua")) out.push(p);
  }
  return out;
}

const isNode = v => Boolean(v) && typeof v === "object" && typeof v.type === "string";
const children = node => Object.values(node).flat().filter(isNode);
const isCatch = node => node?.type === "CallExpression" && node.base.type === "Identifier" && /^x?pcall$/.test(node.base.name);
const argumentsOf = call => [call.arguments ?? call.argument].flat();

// What a condition says about the call in each of its two outcomes: true, false or undefined for unknown.
function outcomes(node, ok) {
  if (node.type === "Identifier" && node.name === ok) return [true, false];
  if (node.type === "UnaryExpression" && node.operator === "not") return outcomes(node.argument, ok).reverse();
  if (node.type === "BinaryExpression" && ["==", "~="].includes(node.operator)
    && node.left.type === "Identifier" && node.left.name === ok && node.right.type === "BooleanLiteral") {
    return node.right.value === (node.operator === "==") ? [true, false] : [false, true];
  }
  if (node.type !== "LogicalExpression") return [undefined, undefined];
  const left = outcomes(node.left, ok), right = outcomes(node.right, ok);
  const either = side => left[side] ?? right[side];
  const both = side => left[side] === right[side] ? left[side] : undefined;
  return node.operator === "and" ? [either(0), both(1)] : [both(0), either(1)];
}

// Follows the error text from a pcall. Reading it where the call is known to have worked reads its result.
class Trace {
  constructor(ok, err) { Object.assign(this, { ok, err, inFailure: false, elsewhere: false, emptyFailure: false }); }
  get reported() { return this.inFailure || (this.elsewhere && !this.emptyFailure); }

  // taken: whether the value goes anywhere. A comparison only looks at it.
  value(node, worked, taken) {
    if (!isNode(node)) return;
    if (node.type === "Identifier") {
      if (node.name === this.err && taken && worked !== true) this[worked === false ? "inFailure" : "elsewhere"] = true;
    } else if (node.type === "LogicalExpression") {
      const [yes, no] = outcomes(node.left, this.ok);
      this.value(node.left, worked, taken && node.operator === "or");
      this.value(node.right, worked ?? (node.operator === "and" ? yes : no), taken);
    } else if (node.type === "BinaryExpression") {
      const compares = /^([=~]=|[<>]=?)$/.test(node.operator);
      for (const side of [node.left, node.right]) this.value(side, worked, taken && !compares);
    } else if (node.type === "UnaryExpression") this.value(node.argument, worked, taken && node.operator !== "not");
    else if (CALLS.has(node.type)) {
      const { base } = node;
      this.value(base, worked, false);
      const keeps = base.name === "tostring" ? taken : base.name !== "type";
      for (const argument of argumentsOf(node)) this.value(argument, worked, keeps);
    } else if (node.type === "FunctionDeclaration") {
      if (!node.parameters.some(p => p.name === this.err)) this.block(node.body, 0, { worked, alive: true });
    } else if (node.type === "MemberExpression") this.value(node.base, worked, taken);
    else if (node.type === "IndexExpression") for (const part of [node.base, node.index]) this.value(part, worked, taken);
    else for (const child of children(node)) this.value(child, worked, true);
  }

  block(body, from, state) {
    let { worked, alive } = state;
    let ends = false;
    for (const s of body.slice(from)) {
      if (!alive || ends) break;
      const written = ["LocalStatement", "AssignmentStatement"].includes(s.type) ? s.variables : [];
      if (s.type === "LocalStatement" || s.type === "AssignmentStatement") {
        for (const init of s.init) this.value(init, worked, true);
        for (const v of written) if (v.type !== "Identifier") this.value(v, worked, true);
        if (written.some(v => v.type === "Identifier" && v.name === this.err)) alive = false;
        else if (written.some(v => v.type === "Identifier" && v.name === this.ok)) worked = undefined;
      } else if (s.type === "IfStatement") {
        let before = worked;
        const after = [];
        let otherwise = false;
        for (const clause of s.clauses) {
          const [yes, no] = clause.condition ? outcomes(clause.condition, this.ok) : [undefined, undefined];
          if (clause.condition) this.value(clause.condition, before, false);
          else otherwise = true;
          const inside = before ?? yes;
          const reported = this.inFailure;
          const result = this.block(clause.body, 0, { worked: inside, alive });
          if (inside === false && worked === undefined && !reported && !this.inFailure) this.emptyFailure = true;
          if (!result.ends) after.push(result);
          before = before ?? no;
        }
        if (!otherwise) after.push({ worked: before, alive });
        if (!after.length) ends = true;
        alive = after.some(r => r.alive);
        const live = after.filter(r => r.alive);
        worked = live.length && live.every(r => r.worked === live[0].worked) ? live[0].worked : undefined;
      } else if (/^(While|Repeat|ForNumeric|ForGeneric|Do)Statement$/.test(s.type)) {
        for (const child of children(s)) if (!s.body.includes(child)) this.value(child, worked, s.type.startsWith("For"));
        const result = this.block(s.body, 0, { worked, alive });
        if (s.type === "DoStatement") ({ worked, alive, ends } = result);
        else if (!result.ends && result.worked !== worked) worked = undefined;
      } else {
        for (const child of children(s)) this.value(child, worked, true);
        ends = /^(Return|Break|Goto)Statement$/.test(s.type)
          || (s.type === "CallStatement" && s.expression.base?.name === "error");
      }
    }
    return { worked, alive, ends };
  }
}

// Whether the caller learns the error: it is returned, handed on, or follows from the two names that hold it.
function reports(call, parents, place) {
  const parent = parents.at(-1);
  if (parent.type === "ReturnStatement") return parent.arguments.at(-1) === call;
  if (CALLS.has(parent.type)) return argumentsOf(parent).at(-1) === call;
  if (parent.type === "TableValue") return parents.at(-2).fields.at(-1) === parent;
  if (!["LocalStatement", "AssignmentStatement"].includes(parent.type)) return false;
  const at = parent.init.indexOf(call);
  const [ok, err] = at === parent.init.length - 1 ? parent.variables.slice(at, at + 2) : [];
  if (!err) return false;
  if (err.type !== "Identifier") return true;
  const trace = new Trace(ok.name, err.name);
  let state = { worked: undefined, alive: true };
  for (let step = place; step && state.alive; step = step.outer) {
    state = trace.block(step.body, step.index + 1, state);
    const declared = step.body.slice(0, step.index + 1).some(s =>
      s.type === "LocalStatement" && s.variables.some(v => v.name === err.name));
    if (declared || state.ends) break;
  }
  return trace.reported;
}

// What a mark says besides the words that make it one.
const reasonOf = text => text.replace(/intentional probe|failure expected|pcall:allow|no log/gi, " ").match(/[\w.]*\w/g) ?? [];

// Comments that run on over several lines count as one.
function marksOf(comments, lines) {
  const blocks = [];
  for (const { value, loc } of comments) {
    const { line, column } = loc.start, last = blocks.at(-1);
    const alone = !lines[line - 1].slice(0, column).trim();
    if (alone && last?.alone && last.end === line - 1) { last.text += " " + value.trim(); last.end = loc.end.line; }
    else blocks.push({ text: value.trim(), alone, line, end: loc.end.line });
  }
  return blocks.filter(block => MARK_RE.test(block.text));
}

// The lines whose error is dropped, the calls a comment marks as expected to fail, and marks that are wrong.
export function checkSource(source) {
  const tree = luaparse.parse(source, { luaVersion: "5.2", locations: true, comments: true });
  const marks = marksOf(tree.comments, source.split(/\r?\n/));
  const dropped = [], marked = [];
  let total = 0;
  function visit(node, parents, place) {
    if (isCatch(node)) {
      total++;
      const { line } = node.loc.start, first = place.body[place.index].loc.start.line;
      const mark = marks.find(m => m.alone ? m.end + 1 === line || m.end + 1 === first : m.line === line);
      if (mark) marked.push({ line, mark });
      else if (!reports(node, parents, place)) dropped.push(line);
    }
    const path = [...parents, node];
    for (const child of children(node)) {
      if (child.type.endsWith("Clause")) {
        if (child.condition) visit(child.condition, [...path, child], place);
        walk(child.body, path, place);
      } else if (!Array.isArray(node.body) || !node.body.includes(child)) visit(child, path, place);
    }
    if (Array.isArray(node.body)) walk(node.body, path, node.type === "FunctionDeclaration" ? null : place);
  }
  function walk(body, parents, outer) {
    body.forEach((statement, index) => visit(statement, parents, { body, index, outer }));
  }
  walk(tree.body, [], null);
  const problems = marks.flatMap(mark => {
    const text = !marked.some(m => m.mark === mark) ? "this mark has no pcall on its line or right below it"
      : reasonOf(mark.text).length < 3 ? "this mark does not say why the call may fail"
        : /[,;:(\u2014-]$/.test(mark.text) ? "the reason of this mark stops in the middle of a sentence" : null;
    return text ? [{ line: mark.line, text }] : [];
  });
  return { total, dropped, problems, marked: marked.map(({ line, mark }) => ({ line, text: mark.text })) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const violations = [];
  let total = 0, marked = 0;
  for (const file of luaFiles(MODULE_DIR)) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");
    const found = checkSource(readFileSync(file, "utf8"));
    total += found.total;
    marked += found.marked.length;
    for (const line of found.dropped) violations.push(`${rel}:${line}  nothing passes on the error of this pcall when it fails`);
    for (const { line, text } of found.problems) violations.push(`${rel}:${line}  ${text}`);
  }
  if (violations.length) {
    console.error("lint:pcall-logging — FAILED\n");
    for (const v of violations) console.error("  " + v);
    console.error(
      `\n${violations.length} problem(s). Fix each by one of:\n` +
        "  - Util.pcall_warn(\"[file] what\", function() ... end)   (logs what failed and why)\n" +
        "  - keep `local ok, err = pcall(...)` and log, return or store `err` where `ok` is false\n" +
        "  - put `-- intentional probe; <why it may fail>.` right above it if a failure is an expected answer,\n" +
        "    and count it in scripts/lint-allow-manifest.json"
    );
    process.exit(1);
  }
  console.log(`lint:pcall-logging — OK (${total} pcall(s) in module/, ${marked} marked as expected to fail, all others pass on their error)`);
}
