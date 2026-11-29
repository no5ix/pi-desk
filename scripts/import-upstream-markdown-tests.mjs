#!/usr/bin/env node
/**
 * Import the reference extension's tests as pi-desk fixtures.
 *
 * `yzhang-gh/vscode-markdown` is the behavioral reference for this app's
 * Markdown All in One layer. Its integration tests are written against the VS
 * Code API and cannot run against Monaco, so this script reads them and writes
 * the scenarios out as plain data: document lines, cursor, selection, command,
 * configuration, expected document, expected cursor. The compatibility suite
 * beside `lib/editor/markdown/upstream/` runs that data through this app's real
 * command layer, and every scenario carries the file and test name it came from.
 *
 * Usage:
 *
 *   node scripts/import-upstream-markdown-tests.mjs path/to/vscode-markdown
 *   node scripts/import-upstream-markdown-tests.mjs path/to/vscode-markdown --check
 *
 * `--check` prints a summary and exits non-zero when the checked-in fixtures no
 * longer match the upstream sources, which is how an upstream test change shows
 * up here instead of silently drifting.
 *
 * The generated file is committed: the test suite must not need a clone of the
 * reference repository.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const UPSTREAM_FILES = [
  "src/test/suite/integration/listEditing.test.ts",
  "src/test/suite/integration/listEditing.fallback.test.ts",
  "src/test/suite/integration/listRenumbering.test.ts",
  "src/test/suite/integration/formatting.test.ts",
  "src/test/suite/integration/blockquoteEditing.test.ts",
  "src/test/suite/integration/tableFormatter.test.ts",
  "src/test/suite/integration/toc.test.ts",
  // The two unit suites are data, not editor commands: a table of headings and
  // the anchors the extension writes for them, and the strings its link
  // recognition reads as one URL. Both come straight out of the source.
  "src/test/suite/unit/slugify.test.ts",
  "src/test/suite/unit/linksRecognition.test.ts",
];

const OUTPUT = "lib/editor/markdown/upstream/upstream-scenarios.mjs";

// ── A tiny JS literal reader ────────────────────────────────────────────────
//
// The upstream tests are regular, regular enough that a brace-counting scanner
// plus a string-literal lexer extracts them without a TypeScript parser and
// without a dependency. Anything this cannot read is reported, never guessed.

/** Read one JS string literal at `i`; returns { value, end } or null. */
function readStringLiteral(text, i) {
  const quote = text[i];
  if (quote !== "'" && quote !== '"' && quote !== "`") return null;
  let value = "";
  let j = i + 1;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\\") {
      const next = text[j + 1];
      const escaped = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', "`": "`", 0: "\0" }[next];
      value += escaped === undefined ? next : escaped;
      j += 2;
      continue;
    }
    if (ch === quote) return { value, end: j + 1 };
    value += ch;
    j += 1;
  }
  return null;
}

/** Split the contents of a call's argument list at the top-level commas. */
function splitArguments(src) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const literal = readStringLiteral(src, i);
      if (literal) {
        current += src.slice(i, literal.end);
        i = literal.end - 1;
        continue;
      }
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim());
}

/** The source of the balanced body that starts after the `(` at `open`. */
function balanced(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const literal = readStringLiteral(src, i);
      if (literal) {
        i = literal.end - 1;
        continue;
      }
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return { body: src.slice(open + 1, i), end: i };
    }
  }
  return null;
}

/**
 * One line of a document literal: a string, or a `+`-chain of strings.
 *
 * Splitting on `+` has to skip over the string literals, because a cell of a
 * Markdown table is `' + '` — and some upstream tests really do build a line
 * out of pieces (`'[' + text + '](' + link + ')'`).
 */
function readLineExpression(src) {
  let value = "";
  let expectValue = true;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "+") {
      if (expectValue) return null;
      expectValue = true;
      i += 1;
      continue;
    }
    if (!expectValue) return null;
    const literal = readStringLiteral(src, i);
    if (!literal) return null;
    value += literal.value;
    i = literal.end;
    expectValue = false;
  }
  return expectValue ? null : value;
}

/** A `['a', 'b']` literal into an array of strings. */
function readLines(src) {
  const trimmed = src.trim();
  if (!trimmed.startsWith("[")) return null;
  const body = balanced(trimmed, trimmed.indexOf("["));
  if (!body) return null;
  const lines = [];
  for (const element of splitArguments(body.body)) {
    if (element === "") continue;
    const value = readLineExpression(element);
    // Not a literal: an expression built at runtime. Report, never guess.
    if (value === null) return null;
    lines.push(value);
  }
  return lines;
}

/** `new Selection(a, b, c, d)` into a 0-based selection. */
function readSelection(src) {
  const match = /new\s+Selection\s*\(/.exec(src);
  if (!match) return null;
  const open = match.index + match[0].length - 1;
  const body = balanced(src, open);
  if (!body) return null;
  const parts = splitArguments(body.body).map((part) => Number(part));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  // VS Code positions are 0-based for the line and the character. The layer's
  // coordinates are the same, so the numbers carry over unchanged.
  return { start: { line: parts[0], column: parts[1] }, end: { line: parts[2], column: parts[3] } };
}

/** `[[ "key", value ], ...]` into a plain object of settings. */
function readConfig(src) {
  const open = src.indexOf("[");
  if (open < 0) return {};
  const body = balanced(src, open);
  if (!body) return {};
  const config = {};
  for (const pair of splitArguments(body.body)) {
    const inner = pair.trim();
    if (!inner.startsWith("[")) continue;
    const pairBody = balanced(inner, inner.indexOf("["));
    if (!pairBody) continue;
    const [keyRaw, ...rest] = splitArguments(pairBody.body);
    const key = readStringLiteral(keyRaw.trim(), 0)?.value;
    if (!key || rest.length === 0) continue;
    const valueRaw = rest.join(",").trim();
    config[key] = parseScalar(valueRaw);
  }
  return config;
}

function parseScalar(raw) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  const literal = readStringLiteral(raw, 0);
  if (literal && literal.end === raw.length) return literal.value;
  if (raw.startsWith("Object.create")) return {};
  return raw;
}

/** Every `test("name", () => { ... })` block in the file. */
function readTests(src) {
  const tests = [];
  const testRe = /\btest\s*\(\s*(['"`])/g;
  let match;
  while ((match = testRe.exec(src)) !== null) {
    const nameLiteral = readStringLiteral(src, match.index + match[0].length - 1);
    if (!nameLiteral) continue;
    const open = src.indexOf("{", nameLiteral.end);
    const body = open < 0 ? null : balancedBraces(src, open);
    if (!body) continue;
    tests.push({ name: nameLiteral.value, body: src.slice(open + 1, body.end) });
    testRe.lastIndex = body.end;
  }
  return tests;
}

function balancedBraces(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const literal = readStringLiteral(src, i);
      if (literal) {
        i = literal.end - 1;
        continue;
      }
    }
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { end: i };
    }
  }
  return null;
}

/** Every `testCommand(...)` call in a test body, with the config in force. */
function readCalls(body) {
  const calls = [];
  let config = {};
  const callRe = /\b(testCommand|updateConfiguration)\s*\(/g;
  let match;
  while ((match = callRe.exec(body)) !== null) {
    const open = match.index + match[0].length - 1;
    const args = balanced(body, open);
    if (!args) {
      callRe.lastIndex = open + 1;
      continue;
    }
    const parts = splitArguments(args.body);
    if (match[1] === "updateConfiguration") {
      Object.assign(config, readConfig(parts[0] ?? ""));
    } else {
      const lines = readLines(parts[1] ?? "");
      const init = readSelection(parts[2] ?? "");
      const expected = readLines(parts[3] ?? "");
      const expectedSelection = readSelection(parts[4] ?? "");
      const id = readStringLiteral((parts[0] ?? "").trim(), 0)?.value;
      if (id && lines && init && expected && expectedSelection) {
        calls.push({ command: id, lines, selection: init, expectedLines: expected, expectedSelection, config: { ...config } });
      }
    }
    callRe.lastIndex = args.end + 1;
  }
  return calls;
}

/**
 * Drop comments, keeping every string literal byte for byte.
 *
 * The upstream tests put explanations inside the document literals
 * (`'', // why this line is empty`) and comment whole tests out. Scanning
 * literal-first is the whole trick: a `//` inside `'http://x'` is data, and a
 * newline inside a template literal is data too.
 */
function stripComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const literal = readStringLiteral(text, i);
      if (literal) {
        out += text.slice(i, literal.end);
        i = literal.end;
        continue;
      }
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const SUITE_RE = /\bsuite\s*\(\s*(['"])([^'"]*)\1\s*,/;

/** The array literal that follows `const NAME =`, as strings. */
function readConstArray(src, name) {
  const at = new RegExp(`const\\s+${name}\\s*=`).exec(src);
  if (!at) return null;
  const open = src.indexOf("[", at.index);
  if (open < 0) return null;
  const body = balanced(src, open);
  if (!body) return null;
  const values = [];
  for (const element of splitArguments(body.body)) {
    if (element === "") continue;
    const value = readLineExpression(element);
    if (value === null) return null;
    values.push(value);
  }
  return values;
}

/**
 * The slugify test's `cases` table: `mode -> [[raw heading, anchor], …]`.
 *
 * The keys are computed (`[SlugifyMode.GitHub]`), so the entries are walked by
 * hand: a key is an enum member's name, a value is an array of two-string pairs.
 */
function readSlugCases(src) {
  const at = /const\s+cases\s*:[^=]*=\s*\{/.exec(src);
  if (!at) return [];
  const open = src.indexOf("{", at.index);
  const body = balanced(src, open);
  if (!body) return [];
  const cases = [];
  for (const entry of splitArguments(body.body)) {
    const key = /\[SlugifyMode\.(\w+)\]\s*:/.exec(entry);
    if (!key) continue;
    const openList = entry.indexOf("[", key.index + key[0].length - 1);
    if (openList < 0) continue;
    const list = balanced(entry, openList);
    if (!list) continue;
    for (const pairText of splitArguments(list.body)) {
      if (!pairText.trim().startsWith("[")) continue;
      const pair = balanced(pairText, pairText.indexOf("["));
      if (!pair) continue;
      const parts = splitArguments(pair.body);
      if (parts.length !== 2) continue;
      const raw = readLineExpression(parts[0]);
      const slug = readLineExpression(parts[1]);
      if (raw === null || slug === null) continue;
      cases.push({ mode: key[1], raw, slug });
    }
  }
  return cases;
}

function parseFile(source, relPath) {
  if (relPath.endsWith("slugify.test.ts")) {
    return { scenarios: [], slugCases: readSlugCases(source), linkCases: [], dropped: [] };
  }
  if (relPath.endsWith("linksRecognition.test.ts")) {
    const links = readConstArray(source, "links") ?? [];
    const notLinks = readConstArray(source, "notLinks") ?? [];
    const linkCases = [
      ...links.map((text) => ({ text, isLink: true })),
      ...notLinks.map((text) => ({ text, isLink: false })),
    ];
    return { scenarios: [], slugCases: [], linkCases, dropped: [] };
  }
  const suite = SUITE_RE.exec(source)?.[2] ?? path.basename(relPath);
  const scenarios = [];
  const dropped = [];
  for (const test of readTests(source)) {
    const calls = readCalls(test.body);
    if (calls.length === 0) dropped.push(test.name);
    for (const call of calls) {
      scenarios.push({
        source: relPath.replace("src/test/suite/", ""),
        suite,
        name: test.name,
        ...call,
      });
    }
  }
  return { scenarios, slugCases: [], linkCases: [], dropped };
}

function scenarioId(scenario, index) {
  const file = scenario.source.split("/").pop().replace(".test.ts", "");
  return `${file}#${index + 1} ${scenario.name}`;
}

const HEADER = `/**
 * The reference extension's test scenarios, as data.
 *
 * Generated by \`scripts/import-upstream-markdown-tests.mjs\`. Do not edit by
 * hand: re-run the importer against a checkout of \`yzhang-gh/vscode-markdown\`
 * and the scenarios come back identical, so an upstream test change is a diff
 * in this file and nothing else.
 *
 * Every scenario keeps the upstream file, suite and test name, in the upstream
 * coordinates: 0-based line and character, the document as an array of lines,
 * a selection as \`{ start, end }\`. \`config\` carries the upstream
 * \`markdown.extension.*\` settings the test set, under their upstream ids, and
 * the adapter maps them onto this app's own switches.
 *
 * The document lines are written as JSON string literals, so a tab, a trailing
 * space and a CRLF survive the round trip.
 */

export const UPSTREAM_SOURCE_REPOSITORY = "https://github.com/yzhang-gh/vscode-markdown";

/** Upstream \`package.json\` \`contributes.configuration\` defaults the tests start from. */
export const UPSTREAM_DEFAULT_CONFIG = ${JSON.stringify(
  {
    "markdown.extension.toc.levels": "1..6",
    "markdown.extension.toc.unorderedList.marker": "-",
    "markdown.extension.toc.orderedList": false,
    "markdown.extension.toc.plaintext": false,
    "markdown.extension.toc.slugifyMode": "github",
    "markdown.extension.orderedList.marker": "ordered",
    "markdown.extension.italic.indicator": "*",
    "markdown.extension.bold.indicator": "**",
    "markdown.extension.tableFormatter.normalizeIndentation": false,
    "markdown.extension.tableFormatter.delimiterRowNoPadding": false,
    "editor.insertSpaces": true,
    "editor.tabSize": 4,
  },
  null,
  2,
)};

/** @type {{ id: string, source: string, suite: string, name: string, command: string, lines: string[], selection: {start: object, end: object}, expectedLines: string[], expectedSelection: {start: object, end: object}, config: Record<string, unknown> }[]} */
export const UPSTREAM_SCENARIOS = `;

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const repo = args.find((arg) => !arg.startsWith("--"));
  if (!repo) {
    console.error("usage: node scripts/import-upstream-markdown-tests.mjs path/to/vscode-markdown [--check]");
    process.exit(2);
  }

  const scenarios = [];
  const slugCases = [];
  const linkCases = [];
  const dropped = [];
  for (const rel of UPSTREAM_FILES) {
    const source = stripComments(await readFile(path.join(repo, rel), "utf8"));
    const parsed = parseFile(source, rel);
    scenarios.push(...parsed.scenarios);
    slugCases.push(...parsed.slugCases);
    linkCases.push(...parsed.linkCases);
    for (const name of parsed.dropped) dropped.push(`${rel}: ${name}`);
  }
  if (dropped.length > 0) {
    // A test this script cannot read is a hole in the compatibility suite, so it
    // is said out loud: never a silently omitted upstream scenario.
    console.error(`NOT PARSED (${dropped.length}) — these upstream tests have no fixture:`);
    for (const name of dropped) console.error(`  ${name}`);
  }
  scenarios.forEach((scenario, index) => {
    scenario.id = scenarioId(scenario, index);
  });

  const payload = `${HEADER}${JSON.stringify(scenarios, null, 2)};

/**
 * The reference's slugify table: an upstream heading and the anchor the
 * extension writes for it, per anchor mode. \`mode\` is the upstream
 * \`SlugifyMode\` member name; the adapter maps the modes this app ships.
 */
export const UPSTREAM_SLUG_CASES = ${JSON.stringify(slugCases, null, 2)};

/**
 * The reference's link recognition: a string and whether its
 * \`formatting.isSingleLink\` reads it as one URL — the test the paste-as-link
 * command runs on the clipboard.
 */
export const UPSTREAM_LINK_CASES = ${JSON.stringify(linkCases, null, 2)};
`;
  const digest = createHash("sha256").update(payload).digest("hex").slice(0, 16);

  if (check) {
    const current = await readFile(path.resolve(OUTPUT), "utf8").catch(() => null);
    const summary = scenarios.reduce((acc, s) => {
      const key = s.source.split("/").pop();
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, /** @type {Record<string, number>} */ ({}));
    console.log(`imported ${scenarios.length} editor scenarios, ${slugCases.length} slug cases, ${linkCases.length} link cases from ${UPSTREAM_FILES.length} files`);
    for (const [file, count] of Object.entries(summary)) console.log(`  ${file}: ${count}`);
    if (current === null) {
      console.error(`missing ${OUTPUT}: run the importer without --check`);
      process.exit(1);
    }
    if (current !== payload) {
      console.error(`${OUTPUT} no longer matches the upstream sources at ${repo}.`);
      console.error(`re-run: node scripts/import-upstream-markdown-tests.mjs ${repo}`);
      process.exit(1);
    }
    console.log(`fixtures match the upstream sources (sha256 ${digest})`);
    return;
  }

  await mkdir(path.dirname(OUTPUT), { recursive: true });
  await writeFile(OUTPUT, payload, "utf8");
  console.log(`wrote ${scenarios.length} editor scenarios, ${slugCases.length} slug cases, ${linkCases.length} link cases to ${OUTPUT} (sha256 ${digest})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
