#!/usr/bin/env node
/**
 * Persistent per-session filesystem executor. The trusted host launcher starts
 * this process under a session-specific Seatbelt profile. File operations are
 * handled here; the shared Pi SDK runtime only sends structured requests.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const MAX_REQUEST = 16 * 1024 * 1024;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_RESULTS = 2000;
const MAX_GREP_BYTES = 50 * 1024;
const MAX_GREP_LINE = 1000;

function text(value) {
  return String(value ?? "");
}

function globMatcher(pattern, options = {}) {
  const value = text(pattern).replace(/^\.\//, "");
  const segments = value.split("/");
  let source = "^";
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (segment === "**") {
      source += index === segments.length - 1 ? ".*" : "(?:[^/]+/)*";
      continue;
    }
    let part = "";
    for (let cursor = 0; cursor < segment.length; cursor++) {
      const character = segment[cursor];
      if (character === "*") part += "[^/]*";
      else if (character === "?") part += "[^/]";
      else if (character === "[" && segment.indexOf("]", cursor + 1) > cursor) {
        const closing = segment.indexOf("]", cursor + 1);
        part += segment.slice(cursor, closing + 1);
        cursor = closing;
      } else {
        const regexSpecial = ".+^$()|{}[]\\";
        part += regexSpecial.includes(character) ? "\\" + character : character;
      }
    }
    source += part;
    if (index < segments.length - 1) source += "/";
  }
  source += "$";
  const regex = new RegExp(source, options.nocase ? "i" : "");
  return {
    match(candidate) {
      const normalized = text(candidate).replace(/^\.\//, "");
      return options.matchBase && !value.includes("/")
        ? regex.test(path.posix.basename(normalized))
        : regex.test(normalized);
    },
  };
}

function isIgnored(relative, rules = []) {
  let ignored = false;
  for (const rule of rules) {
    if (rule.matcher.match(relative)) ignored = !rule.negate;
  }
  return ignored;
}

function resolvePath(input, cwd) {
  const value = text(input).trim();
  if (!value) throw new Error("A path is required.");
  return path.resolve(cwd, value);
}

function walk(root, visit, options = {}, depth = 0) {
  if (depth > 48 || options.stop?.()) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (options.stop?.()) break;
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(root, entry.name);
    const relative = path.relative(options.root ?? root, full).split(path.sep).join("/");
    if (isIgnored(relative, options.ignored)) continue;
    visit(full, entry);
    if (options.stop?.()) return;
    if (entry.isDirectory()) walk(full, visit, options, depth + 1);
  }
}

function readIgnoreMatchers(root, extra = []) {
  const patterns = extra.map((pattern) => ({ pattern, negate: false }));
  try {
    const contents = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
    for (const line of contents.split(/\r?\n/)) {
      const value = line.trim();
      if (!value || value.startsWith("#")) continue;
      const negate = value.startsWith("!");
      const pattern = (negate ? value.slice(1) : value).replace(/^\//, "").replace(/\/$/, "/**");
      patterns.push({ pattern, negate });
    }
  } catch {}
  return patterns.map(({ pattern, negate }) => ({
    matcher: globMatcher(pattern, { matchBase: !pattern.includes("/") }),
    negate,
  }));
}

function readBuffer(params, cwd) {
  const file = resolvePath(params.path, cwd);
  const data = fs.readFileSync(file);
  if (data.length > MAX_FILE) throw new Error("File exceeds the 8 MiB read limit.");
  return data.toString("base64");
}

function readChunk(params, cwd) {
  const file = resolvePath(params.path, cwd);
  const offset = Math.max(0, Math.floor(Number(params.offset) || 0));
  const requestedLength = Math.min(64 * 1024, Math.max(1, Math.floor(Number(params.length) || 64 * 1024)));
  const fd = fs.openSync(file, "r");
  try {
    const stats = fs.fstatSync(fd);
    const snapshotSize = Number.isFinite(params.snapshotSize)
      ? Math.min(stats.size, Math.max(0, Math.floor(params.snapshotSize)))
      : stats.size;
    const length = Math.min(requestedLength, Math.max(0, snapshotSize - offset));
    const buffer = Buffer.alloc(length);
    const bytesRead = length ? fs.readSync(fd, buffer, 0, length, offset) : 0;
    return JSON.stringify({
      data: buffer.subarray(0, bytesRead).toString("base64"),
      bytesRead,
      size: snapshotSize,
    });
  } finally {
    fs.closeSync(fd);
  }
}

function accessPath(params, cwd) {
  const file = resolvePath(params.path, cwd);
  const mode = params.mode === "readwrite" ? fs.constants.R_OK | fs.constants.W_OK : fs.constants.R_OK;
  fs.accessSync(file, mode);
  return "ok";
}

function detectImage(params, cwd) {
  const file = resolvePath(params.path, cwd);
  const fd = fs.openSync(file, "r");
  try {
    const header = Buffer.alloc(32);
    const count = fs.readSync(fd, header, 0, header.length, 0);
    const bytes = header.subarray(0, count);
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
    if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
    if (bytes.length >= 4 && (bytes.subarray(0, 4).toString("ascii") === "II*\u0000" || bytes.subarray(0, 4).toString("ascii") === "MM\u0000*")) return "image/tiff";
    if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
      const brand = bytes.subarray(8, 12).toString("ascii");
      if (brand === "avif" || brand === "avis") return "image/avif";
      if (brand === "heic" || brand === "heix" || brand === "mif1") return "image/heic";
    }
    return "";
  } finally {
    fs.closeSync(fd);
  }
}

function writeFile(params, cwd) {
  const file = resolvePath(params.path, cwd);
  const content = text(params.content);
  if (Buffer.byteLength(content, "utf8") > MAX_FILE) throw new Error("File exceeds the 8 MiB write limit.");
  fs.writeFileSync(file, content, { encoding: "utf8" });
  return "ok";
}

function makeDirectory(params, cwd) {
  fs.mkdirSync(resolvePath(params.path, cwd), { recursive: true });
  return "ok";
}

function exists(params, cwd) {
  return fs.existsSync(resolvePath(params.path, cwd)) ? "true" : "false";
}

function stat(params, cwd) {
  const result = fs.statSync(resolvePath(params.path, cwd));
  return JSON.stringify({ isDirectory: result.isDirectory() });
}

function readdir(params, cwd) {
  return JSON.stringify(fs.readdirSync(resolvePath(params.path, cwd)));
}

function globFiles(params, cwd) {
  const root = resolvePath(params.path, cwd);
  const pattern = text(params.pattern);
  const matcher = globMatcher(pattern, {
    matchBase: !pattern.includes("/"),
  });
  const ignored = readIgnoreMatchers(root, Array.isArray(params.ignore) ? params.ignore : []);
  const results = [];
  let rootStat;
  try { rootStat = fs.statSync(root); } catch { throw new Error("Search path does not exist: " + root); }
  if (!rootStat.isDirectory()) return JSON.stringify([]);
  walk(root, (file, entry) => {
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (matcher.match(relative) || (!pattern.includes("/") && matcher.match(entry.name))) {
      results.push(file);
    }
  }, { root, ignored, stop: () => results.length >= limit });
  const limit = Number.isFinite(params.limit) ? Math.min(MAX_RESULTS, Math.max(1, Math.floor(params.limit))) : 1000;
  return JSON.stringify(results.slice(0, limit));
}

function grepFiles(params, cwd) {
  const searchCwd = params.cwd || cwd;
  const root = resolvePath(params.path || ".", searchCwd);
  const patternText = text(params.pattern);
  if (!patternText) throw new Error("A grep pattern is required.");
  if (patternText.length > 256) throw new Error("Grep patterns are limited to 256 characters.");
  if (/(?:\([^)]*[+*][^)]*\)|\[[^\]]+\])[+*{]/.test(patternText)) {
    throw new Error("Nested quantified grep patterns are not supported.");
  }
  const ignoreCase = Boolean(params.ignoreCase);
  const literal = Boolean(params.literal);
  const needle = ignoreCase ? patternText.toLowerCase() : patternText;
  let regex;
  if (!literal) {
    try { regex = new RegExp(patternText, ignoreCase ? "i" : ""); }
    catch (error) { throw new Error("Invalid grep regular expression: " + error.message); }
  }
  const globText = text(params.glob);
  const excludeGlob = globText.startsWith("!");
  const globPattern = excludeGlob ? globText.slice(1) : globText;
  const glob = globText
    ? globMatcher(globPattern.replace(/^(?:\.\/)+/, ""), {
        matchBase: !globPattern.includes("/"),
      })
    : null;
  const ignored = readIgnoreMatchers(searchCwd);
  const matches = [];
  let bytes = 0;
  let linesTruncated = false;
  const context = Number.isFinite(params.context) ? Math.min(20, Math.max(0, Math.floor(params.context))) : 0;
  const limit = Number.isFinite(params.limit) ? Math.min(MAX_RESULTS, Math.max(1, Math.floor(params.limit))) : 100;
  const files = [];
  let rootStat;
  try { rootStat = fs.statSync(root); } catch { throw new Error("Search path does not exist: " + root); }
  if (rootStat.isFile()) {
    const relative = path.relative(searchCwd, root).split(path.sep).join("/");
    if (!glob || (excludeGlob ? !glob.match(relative) : glob.match(relative))) files.push(root);
  } else walk(root, (file, entry) => {
    if (!entry.isDirectory()) {
      const relative = path.relative(searchCwd, file).split(path.sep).join("/");
      if (!glob || (excludeGlob ? !glob.match(relative) : glob.match(relative))) files.push(file);
    }
  }, { root: searchCwd, ignored });

  files.sort((left, right) => left.localeCompare(right));
  let matchCount = 0;
  let limitReached = false;
  for (const file of files) {
    let statInfo;
    try { statInfo = fs.statSync(file); } catch { continue; }
    if (!statInfo.isFile() || statInfo.size > MAX_FILE) continue;
    let content;
    try { content = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (content.includes("\u0000")) continue;
    const lines = content.split(/\r?\n/);
    const matching = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 128 * 1024) continue;
      let matched = false;
      if (literal) {
        matched = (ignoreCase ? line.toLowerCase() : line).includes(needle);
      } else {
        regex.lastIndex = 0;
        matched = regex.test(line);
      }
      if (matched) matching.push(i);
    }
    for (const index of matching) {
      matchCount++;
      if (matchCount > limit) { limitReached = true; break; }
      const start = Math.max(0, index - context);
      const end = Math.min(lines.length - 1, index + context);
      for (let lineIndex = start; lineIndex <= end; lineIndex++) {
        const prefix = lineIndex === index ? ":" : "-";
        let lineText = lines[lineIndex];
        if (lineText.length > MAX_GREP_LINE) {
          lineText = lineText.slice(0, MAX_GREP_LINE) + "…";
          linesTruncated = true;
        }
        const relative = path.relative(searchCwd, file).split(path.sep).join("/") || path.basename(file);
        const outputLine = relative + ":" + (lineIndex + 1) + prefix + lineText;
        if (matches.includes(outputLine)) continue;
        const nextBytes = Buffer.byteLength(outputLine, "utf8") + 1;
        if (bytes + nextBytes > MAX_GREP_BYTES) {
          limitReached = true;
          break;
        }
        matches.push(outputLine);
        bytes += nextBytes;
      }
      if (limitReached) break;
    }
    if (limitReached) break;
  }
  const details = {};
  if (limitReached && matchCount > limit) details.matchLimitReached = limit;
  if (linesTruncated) details.linesTruncated = true;
  let output = matches.join("\n");
  if (matchCount === 0) output = "No matches found.";
  if (limitReached) output += "\n\n[Search output truncated by the configured result limit.]";
  return JSON.stringify({ text: output, details: Object.keys(details).length ? details : undefined });
}

function execute(operation, params, cwd) {
  switch (operation) {
    case "read-buffer": return readBuffer(params, cwd);
    case "read-chunk": return readChunk(params, cwd);
    case "access": return accessPath(params, cwd);
    case "detect-image": return detectImage(params, cwd);
    case "write-file": return writeFile(params, cwd);
    case "mkdir": return makeDirectory(params, cwd);
    case "exists": return exists(params, cwd);
    case "stat": return stat(params, cwd);
    case "readdir": return readdir(params, cwd);
    case "glob": return globFiles(params, cwd);
    case "grep": return grepFiles(params, cwd);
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
    process.stdout.write(JSON.stringify({
      id: typeof request?.id === "string" ? request.id : "",
      error: error instanceof Error ? error.message : String(error),
      ...(typeof error?.code === "string" ? { code: error.code } : {}),
    }) + "\n");
  }
});
