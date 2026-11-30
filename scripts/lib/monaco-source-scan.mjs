/**
 * Shared scanning helpers for `generate-monaco-keys.mjs`.
 *
 * The generator reads JavaScript that a bundler emitted, not a package with a
 * public data API: an option's default is a literal in a constructor, a keybinding
 * is a number annotated by a trailing comment, and a `when` clause is an
 * expression over context-key objects. So the extraction is text work, and the
 * pieces of it are worth naming: a balanced-block reader, a literal reader, and a
 * small English-text reader for the `nls.localize(…, "…")` calls.
 */

/** The text between the `{` at `open` and its matching `}`. */
export function blockBody(text, open) {
  if (text[open] !== "{") return null;
  let depth = 0;
  let inString = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") { i++; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { inString = ch; continue; }
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

/** The index of the `{` that opens the object literal at/after `from`, or -1. */
export function openBraceAfter(text, from) {
  const idx = text.indexOf("{", from);
  return idx;
}

/** A `key: <value>` at the top level of a schema block: the value text, trimmed. */
export function fieldText(block, key) {
  // Walk the block and only accept the key at brace depth 0, so a nested
  // `anyOf: [{ type: 'number' }]` never answers a question about the outer field.
  let depth = 0;
  let inString = null;
  for (let i = 0; i < block.length; i++) {
    const ch = block[i];
    if (inString) {
      if (ch === "\\") { i++; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { inString = ch; continue; }
    if (ch === "{" || ch === "[" || ch === "(") { depth++; continue; }
    if (ch === "}" || ch === "]" || ch === ")") { depth--; continue; }
    if (depth !== 0) continue;
    if (ch === "'" || ch === '"') continue;
    const rest = block.slice(i);
    const match = new RegExp(`^(${key})\\s*:`).exec(rest);
    if (!match) continue;
    const from = i + match[0].length;
    let valueDepth = 0;
    let valueString = null;
    for (let j = from; j < block.length; j++) {
      const c = block[j];
      if (valueString) {
        if (c === "\\") { j++; continue; }
        if (c === valueString) valueString = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") { valueString = c; continue; }
      if (c === "{" || c === "[" || c === "(") valueDepth++;
      if (c === "}" || c === "]" || c === ")") valueDepth--;
      if (c === "," && valueDepth === 0) return block.slice(from, j).trim();
    }
    return block.slice(from).trim();
  }
  return null;
}

/** Every `name: { … }` pair at the top level of a block. */
export function topLevelObjects(block) {
  const found = [];
  for (const match of block.matchAll(/^\s*'?([A-Za-z0-9_.\-]+)'?:\s*\{/gm)) {
    const body = blockBody(block, match.index + match[0].length - 1);
    if (body !== null) found.push({ name: match[1], body });
  }
  return found;
}

/** A JSON-ish literal from source text, or `null` when it is not a literal. */
export function literalValue(text) {
  if (text === undefined || text === null) return null;
  const value = text.trim();
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if (/^'(.*)'$/s.test(value) || /^"(.*)"$/s.test(value)) {
    const match = /^['"](.*)['"]$/s.exec(value);
    const inner = match ? match[1] : "";
    return inner.replace(/\\n/g, "\n").replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (value.startsWith("[")) {
    const body = blockBodySquare(value);
    if (body === null) return null;
    const parts = splitTopLevel(body);
    const items = parts.map((p) => literalValue(p));
    return items.every((i) => i !== null || parts.length === 0) ? items : null;
  }
  return null;
}

/** The inside of a `[...]` literal. */
function blockBodySquare(text) {
  if (text[0] !== "[") return null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "[") depth++;
    if (ch === "]") {
      depth--;
      if (depth === 0) return text.slice(1, i);
    }
  }
  return null;
}

/** Split on top-level commas. */
export function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let inString = null;
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      current += ch;
      if (ch === "\\") { current += text[i + 1] ?? ""; i++; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { inString = ch; current += ch; continue; }
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    if (ch === "}" || ch === "]" || ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(current.trim()); current = ""; continue; }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/**
 * The English text of `nls.localize('key', "text")`, `nls.localize2('key', "text")`,
 * `nls.localize({…}, "text")` or a bare string literal. The message is the **second**
 * argument: the call often ends with placeholder strings, and the last quoted string
 * in the call is a placeholder, not the sentence.
 */
export function localizeText(text) {
  if (!text) return null;
  const trimmed = text.trim();
  const call = /^nls\.localize2?\(/.exec(trimmed);
  if (call) {
    const args = balancedParenArgs(trimmed, trimmed.indexOf("("));
    if (args) {
      const message = args[1] ?? args[0];
      const literal = literalValue(message ?? "");
      return typeof literal === "string" ? literal : null;
    }
  }
  const literal = literalValue(trimmed);
  return typeof literal === "string" ? literal : null;
}

/** The arguments of the `(` at `open`. */
export function balancedParenArgs(text, open) {
  if (text[open] !== "(") return null;
  let depth = 0;
  let inString = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") { i++; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { inString = ch; continue; }
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    if (ch === ")" || ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return splitTopLevel(text.slice(open + 1, i));
    }
  }
  return null;
}

/** The value of a `const NAME = { … };` object literal, as source text. */
export function constObjectBody(text, name) {
  const decl = new RegExp(`(export )?const ${name} = \\{`).exec(text);
  if (!decl) return null;
  return blockBody(text, decl.index + decl[0].length - 1);
}
