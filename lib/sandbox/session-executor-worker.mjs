#!/usr/bin/env node
/**
 * Per-session filesystem executor. This process is launched by the trusted
 * host sibling under a session-specific Seatbelt profile. It is intentionally
 * small and persistent: tool calls are JSON-line requests, not new processes.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const MAX_REQUEST = 16 * 1024 * 1024;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_RESULTS = 2000;

function text(value) {
  return String(value ?? "");
}
function globRegex(glob) {
  const escaped = text(glob).replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/[{}]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp("^" + escaped + "$");
}
function walk(root, visit, depth = 0) {
  if (depth > 40) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(root, entry.name);
    visit(full, entry);
    if (entry.isDirectory()) walk(full, visit, depth + 1);
  }
}
function resolvePath(input, cwd) {
  const value = text(input).trim();
  if (!value) throw new Error("A path is required.");
  return path.resolve(cwd, value);
}
function readFile(params, cwd) {
  const file = resolvePath(params.path, cwd);
  const data = fs.readFileSync(file);
  if (data.length > MAX_FILE) throw new Error("File exceeds the 8 MiB read limit.");
  const content = data.toString("utf8");
  const lines = content.split(/\r?\n/);
  const offset = Math.max(1, Number.isInteger(params.offset) ? params.offset : 1);
  const limit = Number.isInteger(params.limit) && params.limit > 0 ? params.limit : lines.length;
  return lines.slice(offset - 1, offset - 1 + limit).map((line, index) => String(offset + index).padStart(5) + "  " + line).join("\n");
}
function writeFile(params, cwd) {
  const file = resolvePath(params.path, cwd);
  const content = text(params.content);
  if (Buffer.byteLength(content, "utf8") > MAX_FILE) throw new Error("File exceeds the 8 MiB write limit.");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { encoding: "utf8" });
  return "Successfully wrote " + file + " (" + Buffer.byteLength(content, "utf8") + " bytes).";
}
function editFile(params, cwd) {
  const file = resolvePath(params.path, cwd);
  const original = fs.readFileSync(file, "utf8");
  const oldText = text(params.oldText);
  const newText = text(params.newText);
  if (!oldText) throw new Error("oldText must not be empty.");
  const first = original.indexOf(oldText);
  if (first < 0) throw new Error("The exact oldText was not found in " + file + ".");
  if (original.indexOf(oldText, first + oldText.length) >= 0) throw new Error("oldText occurs more than once in " + file + "; provide a unique match.");
  const updated = original.slice(0, first) + newText + original.slice(first + oldText.length);
  fs.writeFileSync(file, updated, "utf8");
  return "Successfully edited " + file + ".";
}
function grepFiles(params, cwd) {
  const root = resolvePath(params.path || ".", cwd);
  const pattern = new RegExp(text(params.pattern), params.ignoreCase ? "i" : "");
  const glob = params.glob ? globRegex(params.glob) : null;
  const matches = [];
  const visit = (file, entry) => {
    if (entry.isDirectory() || (glob && !glob.test(path.relative(root, file).split(path.sep).join("/")))) return;
    let stat;
    try { stat = fs.statSync(file); } catch { return; }
    if (!stat.isFile() || stat.size > MAX_FILE) return;
    let data;
    try { data = fs.readFileSync(file, "utf8"); } catch { return; }
    if (data.includes("\u0000")) return;
    const lines = data.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (pattern.test(lines[i])) {
        matches.push(path.relative(cwd, file) + ":" + (i + 1) + ":" + lines[i]);
        if (matches.length >= MAX_RESULTS) return;
      }
      pattern.lastIndex = 0;
    }
  };
  let stat;
  try { stat = fs.statSync(root); } catch { throw new Error("Search path does not exist: " + root); }
  if (stat.isFile()) visit(root, { isDirectory: () => false });
  else walk(root, visit);
  return matches.length ? matches.join("\n") : "No matches found.";
}
function findFiles(params, cwd) {
  const root = resolvePath(params.path || ".", cwd);
  const matcher = globRegex(params.pattern || "*");
  const results = [];
  walk(root, (file, entry) => {
    if (matcher.test(entry.name) || matcher.test(path.relative(root, file).split(path.sep).join("/"))) {
      results.push(path.relative(cwd, file) + (entry.isDirectory() ? "/" : ""));
    }
  });
  return results.slice(0, MAX_RESULTS).join("\n") || "No matching files found.";
}
function listDirectory(params, cwd) {
  const directory = resolvePath(params.path || ".", cwd);
  const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  return entries.map((entry) => entry.name + (entry.isDirectory() ? "/" : "")).join("\n") || "(empty directory)";
}
function execute(operation, params, cwd) {
  switch (operation) {
    case "read": return readFile(params, cwd);
    case "write": return writeFile(params, cwd);
    case "edit": return editFile(params, cwd);
    case "grep": return grepFiles(params, cwd);
    case "find": return findFiles(params, cwd);
    case "ls": return listDirectory(params, cwd);
    default: throw new Error("Unsupported filesystem operation.");
  }
}
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (Buffer.byteLength(line, "utf8") > MAX_REQUEST) return;
  let request;
  try {
    request = JSON.parse(line);
    if (!request || typeof request.id !== "string" || typeof request.operation !== "string" || !request.params || typeof request.params !== "object" || typeof request.cwd !== "string") {
      throw new Error("Invalid filesystem request.");
    }
    const result = execute(request.operation, request.params, request.cwd);
    process.stdout.write(JSON.stringify({ id: request.id, result }) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ id: typeof request?.id === "string" ? request.id : "", error: error instanceof Error ? error.message : String(error) }) + "\n");
  }
});
