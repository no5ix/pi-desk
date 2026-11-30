#!/usr/bin/env node
/**
 * Generate `lib/editor/settings/monaco-generated.ts` from the **installed** Monaco.
 *
 * The Keyboard Shortcuts editor has to answer three questions it cannot guess at:
 * what a key is called, what a keybinding looks like on this platform, and what
 * chord Monaco itself binds a command to out of the box. Monaco's public typings
 * answer none of them: `KeyCode` is a `const enum` (erased in the ESM build),
 * `getSupportedActions()` gives ids and labels but no keybindings, and the
 * standalone keybinding service is not public API.
 *
 * So the answers are read out of the package this app ships:
 *
 *  - `monaco.d.ts`            → the `KeyCode` enum (name → number);
 *  - `esm/vs/base/common/keyCodes.js`
 *                             → the scan-code table, whose rows carry the key code
 *                               number, its enum name, and the two user-settings
 *                               labels ("down", "[", "OEM_MINUS");
 *  - `esm/vs/base/common/keybindings.js`
 *                             → the modifier bits (the number 2048 annotated
 *                               `KeyMod.CtrlCmd` in a trailing comment);
 *  - `esm/vs/editor/**`       → every editor action: its id, its English label,
 *                               its default `primary`/`secondary` chords, its
 *                               weight and its when-expression, all of which the
 *                               ESM build leaves in comments next to the numbers;
 *  - `new RawContextKey('name')` declarations → the context-key names, so a
 *                               `kbExpr` in the source becomes a real `when` clause.
 *
 * Run it with `node scripts/generate-monaco-keys.mjs` after an Monaco bump.
 * `lib/editor/settings/monaco-generated.test.mjs` regenerates the same text in
 * memory and fails on drift, so the table cannot quietly fall behind the package.
 */

import { readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  balancedParenArgs,
  blockBody,
  fieldText,
  literalValue,
  localizeText,
  splitTopLevel,
  topLevelObjects,
} from "./lib/monaco-source-scan.mjs";

const root = process.argv[2] ?? process.cwd();
const monacoDir = path.join(root, "node_modules/monaco-editor");
// The second argument is the output path, so `monaco-generated.test.mjs` can
// regenerate into a scratch file and compare it with the committed table.
const outPath = process.argv[3]
  ? path.resolve(process.argv[3])
  : path.join(root, "lib/editor/settings/monaco-generated.ts");

if (!existsSync(monacoDir)) {
  console.error("monaco-editor is not installed; run `npm ci` first.");
  process.exit(1);
}

const read = (p) => readFile(path.join(monacoDir, p), "utf8");
const readAbs = (p) => readFile(p, "utf8");

/* ---------------------------------------------------------------- version */

const version = JSON.parse(await read("package.json")).version;

/* ---------------------------------------------------------- KeyCode enum */

const dts = await read("monaco.d.ts");
const enumStart = dts.indexOf("export enum KeyCode {");
if (enumStart < 0) throw new Error("monaco.d.ts: no `export enum KeyCode`");
const enumBlock = dts.slice(enumStart, dts.indexOf("\n    }", enumStart));
/**
 * KeyCode enum name → number. The rows carry a trailing comment (`Numpad0 = 98,//
 * VK_NUMPAD0, 0x60, …`), so the pattern must not demand the line end after the
 * number: an anchored regex silently loses the numpad, and the keyboard page has
 * no word for those keys.
 */
const keyCodeByName = new Map();
for (const match of enumBlock.matchAll(/^\s{4,}([A-Za-z0-9_]+)\s*=\s*(\d+)\b/gm)) {
  keyCodeByName.set(match[1], Number(match[2]));
}
if (keyCodeByName.size < 120) throw new Error(`KeyCode enum looks wrong (${keyCodeByName.size} entries)`);

/* ------------------------------------------------- the scan-code table */

const keyCodesSource = await read("esm/vs/base/common/keyCodes.js");
/**
 * One row of the table:
 *   [code, scanCode /* ScanCode.X *\/, 'ScanName', keyCode /* KeyCode.Y *\/, 'KeyStr', vk, 'VK_X', usLabel, generalLabel]
 * `empty` marks a slot with no value.
 */
// A string column is `empty`, `'Word'`, or an escaped literal (`'\\'`, `'\''`).
// The escapes matter: the Backslash and Quote rows are exactly the chords a user
// types, and a regex that stops at the inner quote silently drops those key codes.
const STR = "(empty|'(?:[^'\\\\]|\\\\.)*')";
const ROW = new RegExp(
  `^\\s*\\[\\d+, \\d+ /\\* ScanCode\\.\\w+ \\*/, ${STR}, (\\d+) /\\* KeyCode\\.(\\w+) \\*/, ${STR}, \\d+, '[^']*', ${STR}, ${STR}\\],$`,
  "gm",
);
/** keyCode number → the label a keybindings.json uses ("down", "[", "Enter"). */
const keyCodeUserLabel = new Map();
/** keyCode number → the enum name ("DownArrow"), for display and debugging. */
const keyCodeName = new Map();
for (const match of keyCodesSource.matchAll(ROW)) {
  const [, , keyCode, enumName, keyStr, usLabel, generalLabel] = match;
  const code = Number(keyCode);
  const literal = (v) => {
    if (v === "empty" || v === undefined) return "";
    const inner = v.replace(/^'|'$/g, "");
    return inner.replace(/\\(.)/g, "$1");
  };
  const label = literal(usLabel) || literal(generalLabel) || literal(keyStr);
  if (!label) continue;
  if (!keyCodeUserLabel.has(code)) keyCodeUserLabel.set(code, label);
  if (!keyCodeName.has(code)) keyCodeName.set(code, enumName || literal(keyStr));
}
if (keyCodeUserLabel.size < 100) throw new Error(`scan-code table looks wrong (${keyCodeUserLabel.size} entries)`);

/**
 * A name is only a *word* if the code behind it can be named back.
 *
 * `KeyCode` carries sentinels (`MAX_VALUE`, `KEY_IN_COMPOSITION`) and the
 * modifier key codes (`Ctrl`, `Shift`, `Alt`, `Meta`, `ContextMenu`), none of
 * which the scan-code table gives a user-settings label. Keeping them would let
 * a reader type `max_value` into a shortcut, and would leave the codec with names
 * whose codes it cannot print — so the three maps (name → code, code → name,
 * code → label) are kept in step by dropping the codes that have no label.
 */
for (const [name, code] of [...keyCodeByName]) {
  if (!keyCodeUserLabel.has(code)) keyCodeByName.delete(name);
}
if (keyCodeByName.size < 100) throw new Error(`too few typeable key codes (${keyCodeByName.size})`)

/* ------------------------------------------------------- modifier bits */

const keybindingsSource = await read("esm/vs/base/common/keybindings.js");
const keyModBits = {};
for (const match of keybindingsSource.matchAll(/(\d+) \/\* BinaryKeybindingsMask\.(CtrlCmd|Shift|Alt|WinCtrl) \*\//g)) {
  keyModBits[match[2]] = Number(match[1]);
}
for (const name of ["CtrlCmd", "Shift", "Alt", "WinCtrl"]) {
  if (!keyModBits[name]) throw new Error(`keybindings.js: no bit for KeyMod.${name}`);
}
const CHORD_SHIFT = 16;

/* --------------------------------------------------- context key names */

/** `EditorContextKeys.focus` → `editorTextFocus`; `.writable` → `!editorReadonly`. */
const contextKeyNames = new Map();
async function* jsFiles(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* jsFiles(full);
    else if (entry.name.endsWith(".js")) yield full;
  }
}
const editorRoot = path.join(monacoDir, "esm/vs/editor");
const editorSources = [];
for await (const file of jsFiles(editorRoot)) editorSources.push({ file, text: await readAbs(file) });

for (const { text } of editorSources) {
  for (const match of text.matchAll(/^\s*([\w$.]+)\.(\w+) = new RawContextKey\('([^']+)'/gm)) {
    contextKeyNames.set(`${match[1]}.${match[2]}`, match[3]);
  }
  // `EditorContextKeys.writable = EditorContextKeys.readOnly.toNegated()`
  for (const match of text.matchAll(/^\s*([\w$.]+)\.(\w+) = ([\w$.]+)\.toNegated\(\);/gm)) {
    const target = `${match[1]}.${match[2]}`;
    const base = contextKeyNames.get(`${match[3]}`) ?? contextKeyNames.get(`${match[3].split(".").slice(0, 2).join(".")}`);
    if (base) contextKeyNames.set(target, `!${base}`);
  }
}
// A two-step definition (writable is defined from readOnly, which is a RawContextKey)
// resolves on the second pass.
for (const { text } of editorSources) {
  for (const match of text.matchAll(/^\s*([\w$.]+)\.(\w+) = ([\w$.]+)\.toNegated\(\);/gm)) {
    const target = `${match[1]}.${match[2]}`;
    if (contextKeyNames.has(target)) continue;
    const base = contextKeyNames.get(`${match[3]}`) ?? contextKeyNames.get(`${match[3].split(".").slice(0, 2).join(".")}`);
    if (base) contextKeyNames.set(target, `!${base}`);
  }
}

/** Split a call argument list on top-level commas. */
function splitArgs(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    if (ch === ")" || ch === "]" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/**
 * A when-expression in the source, as a context-key expression string.
 * `null` means "this app cannot express it"; the caller keeps the raw text for
 * display and never registers it.
 */
function whenFromExpression(text, depth = 0) {
  if (text === undefined || depth > 6) return null;
  const expr = text.trim().replace(/\s+/g, " ");
  if (!expr) return null;
  if (/^(undefined|null|Int\b|true|false)$/.test(expr)) return null;
  const call = /^ContextKeyExpr\.(and|or|not|equals|regex)(?:2|3)?\(([\s\S]*)\)$/s.exec(expr);
  if (call) {
    const args = splitArgs(call[2]).map((a) => whenFromExpression(a, depth + 1));
    if (call[1] === "not") return args[0] ? `!${args[0]}` : null;
    if (call[1] === "equals") return args[0] && args[1] ? `${args[0]} == ${args[1]}` : null;
    if (args.some((a) => a === null)) return null;
    return args.length ? `(${args.join(call[1] === "and" ? " && " : " || ")})` : null;
  }
  const negated = /^([\w$.]+)\.toNegated\(\)$/.exec(expr);
  if (negated) {
    const base = contextKeyNames.get(negated[1]);
    return base ? `!${base}` : null;
  }
  const undefinedCheck = /^([\w$.]+)\.isUndefined\(\)$/.exec(expr);
  if (undefinedCheck) {
    const base = contextKeyNames.get(undefinedCheck[1]);
    return base ? `!${base}` : null;
  }
  const equals = /^([\w$.]+)\.equalsTo\((.*)\)$/.exec(expr);
  if (equals) {
    const base = contextKeyNames.get(equals[1]);
    return base ? `${base} == ${equals[2].trim()}` : null;
  }
  return contextKeyNames.get(expr) ?? null;
}

/* ------------------------------------------------- action registrations */

/** `id` → the action's English label (the source's `label: nls.localize(…, "Move Line Down")`). */
const actionLabels = new Map();
/** The default keybindings, one entry per chord. */
const defaultKeybindings = [];
/** Actions with no chord at all, for the command list. */
const actionsWithoutKeybinding = new Set();

/**
 * Evaluate one keybinding expression: `512 /* KeyMod.Alt *\/ | 18 /* KeyCode.DownArrow *\/`,
 * or `KeyChord(a, b)`. Returns the numeric keybinding, plus the parts that name it.
 */
function evaluateKeybinding(expr) {
  const text = expr.trim();
  const chord = /^KeyChord\(([\s\S]*)\)$/.exec(text);
  if (chord) {
    const args = splitArgs(chord[1]);
    if (args.length !== 2) return null;
    const first = evaluateKeybinding(args[0]);
    const second = evaluateKeybinding(args[1]);
    if (!first || !second) return null;
    return { value: (first.value | ((second.value & 0xffff) << CHORD_SHIFT)) >>> 0, chord: [first, second] };
  }
  let value = 0;
  const mods = [];
  let key = null;
  let ok = false;
  for (const token of text.split("|")) {
    const match = /\b(\d+)\s*\/\*\s*(KeyMod\.(\w+)|KeyCode\.(\w+))\s*\*\//.exec(token);
    if (!match) return null;
    ok = true;
    value |= Number(match[1]);
    if (match[3]) mods.push(match[3]);
    else key = match[4];
  }
  if (!ok) return null;
  return { value: value >>> 0, mods, key, chord: null };
}

const MOD_ORDER = ["CtrlCmd", "Shift", "Alt", "WinCtrl"];
const MOD_WORD = { CtrlCmd: "mod", Shift: "shift", Alt: "alt", WinCtrl: "ctrl" };

/** The canonical keybindings.json chord for a parsed keybinding. */
function chordText(parsed) {
  if (!parsed) return null;
  if (parsed.chord) {
    const parts = [chordText(parsed.chord[0]), chordText(parsed.chord[1])];
    return parts.every(Boolean) ? parts.join(" ") : null;
  }
  if (!parsed.key) return null;
  const label = keyCodeUserLabel.get(keyCodeByName.get(parsed.key) ?? -1);
  if (!label) return null;
  const mods = MOD_ORDER.filter((m) => parsed.mods.includes(m)).map((m) => MOD_WORD[m]);
  return [...mods, label.toLowerCase()].join("+");
}

/**
 * The object literal that carries an `id: '…'` registration — the innermost pair
 * of braces around the match, which is the `super({ … })` argument of the action's
 * constructor (`registerEditorAction2`, `registerEditorCommand`,
 * `CommandsRegistry.registerCommand`).
 *
 * The scan is anchored on this body, not on a fixed number of characters after the
 * id. A window that runs past the registration reads the **next** command's
 * `kbOpts` and attributes its chords to this one: `cancelSelection` was listed
 * twice on `escape` because the window reached into `removeSecondaryCursors`, and
 * the Keyboard Shortcuts page then rendered two React children with one key.
 */
function registrationBody(text, idIndex) {
  let depth = 0;
  for (let i = idIndex - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === "}") depth += 1;
    else if (ch === "{") {
      if (depth === 0) return blockBody(text, i);
      depth -= 1;
    }
  }
  return null;
}

/** One `keybinding` value, spread over an array (`secondary: [a, b]`) into one rule each. */
function chordList(raw) {
  const value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) {
    const parts = splitTopLevel(value.slice(1, -1));
    return parts.length ? parts : [];
  }
  return [value];
}

/**
 * The chords of one keybinding block — `kbOpts` in the older descriptor, `keybinding`
 * in the newer one — each with the list (`primary`/`secondary`) and the platform it
 * belongs to.
 *
 * The block's platform entries come in two shapes: a bare keybinding number, or a
 * `{ primary, secondary }` object that often spans several lines. Both are read
 * here. Reading only one-line values made a multi-line `mac: { primary: … }` look
 * like a chord for every platform, and a value with no trailing comma (the last
 * property of the block) was dropped entirely.
 */
function chordRules(chordsBlock) {
  const rules = [];
  const add = (kind, platform, raw) => {
    for (const item of chordList(raw)) rules.push({ kind, platform, raw: item });
  };
  for (const kind of ["primary", "secondary"]) {
    const raw = fieldText(chordsBlock, kind);
    if (raw) add(kind, null, raw);
  }
  for (const platform of ["win", "linux", "mac"]) {
    const raw = fieldText(chordsBlock, platform);
    if (!raw) continue;
    const body = raw.trim().startsWith("{") ? blockBody(raw.trim(), 0) : null;
    if (body === null) {
      add("primary", platform, raw);
      continue;
    }
    for (const kind of ["primary", "secondary"]) {
      const value = fieldText(body, kind);
      if (value) add(kind, platform, value);
    }
  }
  return rules;
}

/**
 * The English title of a registration, from `label:` (the older descriptor) or
 * `title:` (the newer one).
 *
 * The newer descriptor is often an object: `{ …nls.localize2('goToReferences.label',
 * "Go to References"), mnemonicTitle: … }` or `{ value: '…', original: '…' }`.
 * A registration may carry neither — the clipboard commands ship with an id and a
 * menu title only — and the caller then spells the title from the id.
 */
function labelLiteralText(text) {
  const direct = localizeText(text);
  if (direct) return direct;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  const body = blockBody(trimmed, 0);
  if (body === null) return null;
  const call = /nls\.localize2?\(/.exec(body);
  if (call) {
    const args = balancedParenArgs(body, call.index + call[0].length - 1);
    const literal = literalValue(args?.[1] ?? args?.[0] ?? "");
    if (typeof literal === "string") return literal;
  }
  const value = fieldText(body, "value");
  return value ? localizeText(value) : null;
}

function registrationLabel(region) {
  for (const key of ["label", "title"]) {
    const field = fieldText(region, key);
    const title = field ? labelLiteralText(field) : null;
    if (title) return title;
  }
  return null;
}

/** The first object literal inside a field's text — the options block itself. */
function firstObject(text) {
  if (!text) return null;
  const open = text.indexOf("{");
  return open >= 0 ? blockBody(text, open) : null;
}

/**
 * The keybinding blocks one registration declares.
 *
 * Monaco 0.52 ships four shapes:
 *  - `kbOpts: { kbExpr, primary, … }` (the older descriptor);
 *  - `kbOpts: (platform.isNative ? { … } : undefined)` — a conditional that wraps
 *    one, which is how the clipboard commands skip the browser build;
 *  - `keybinding: { when, primary, … }`, and `keybinding: [ {…}, {…} ]` — an array
 *    of rules, each with its own clause (rename and the go-to-peek actions register
 *    that way, and reading only the first object silently loses the rest);
 *  - the flattest descriptor, where `primary`, `when` and `weight` sit beside the `id`.
 *
 * Every block is read on its own, so a registration with two rules contributes both,
 * each with its own `when` clause.
 */
function chordBlocks(region) {
  const blocks = [];
  for (const field of ["kbOpts", "keybinding"]) {
    const text = fieldText(region, field);
    if (!text) continue;
    const trimmed = text.trim();
    if (trimmed.startsWith("[")) {
      for (const part of splitTopLevel(trimmed.slice(1, trimmed.lastIndexOf("]")))) {
        const block = firstObject(part);
        if (block) blocks.push(block);
      }
      continue;
    }
    const block = firstObject(trimmed);
    if (block) blocks.push(block);
  }
  if (!blocks.length && chordRules(region).length) blocks.push(region);
  return blocks;
}

for (const { file, text } of editorSources) {
  // A registration is the object literal that carries the `id: '…'`; its own fields
  // answer everything about it, and nothing outside it belongs to it.
  for (const match of text.matchAll(/\bid: '([a-zA-Z0-9_.\-]+)'/g)) {
    const id = match[1];
    if (!/^(editor|accessibilitySupport|arguments|cancel|copy|cut|paste|redo|undo|selection|cursor|clipboard|settings|values|toggle|list|workbench|extension|editorStandalone|stickyScroll)/.test(id)) continue;
    const region = registrationBody(text, match.index);
    // The body must be the registration of *this* id: a stray `id:` inside a
    // string or a comment must not borrow a neighbouring command's keys.
    if (region === null) continue;
    const ownId = fieldText(region, "id");
    if (ownId === null || ownId.replace(/^['"]|['"]$/g, "") !== id) continue;
    const precondition = fieldText(region, "precondition");
    const preconditionWhen = precondition ? whenFromExpression(precondition) : null;
    const blocks = chordBlocks(region);
    // Not every object with an `id` is a command. The configuration registry registers
    // `{ id: 'editor', title: nls.localize(…, "Editor"), properties: … }`, and a menu item
    // carries a bare `{ id: 'editor' }`. A command descriptor has an action's fields:
    // a label, an alias, a precondition, a handler, menu options, a keybinding block,
    // or chords of its own. Reading a configuration's `title` would invent a command
    // named `editor` and put it on the shortcuts page.
    const isCommand = blocks.length > 0
      || ["label", "alias", "precondition", "handler", "run", "kbOpts", "keybinding", "menuOpts", "contextMenuOpts"]
        .some((field) => fieldText(region, field) !== null);
    const label = isCommand ? registrationLabel(region) : null;
    if (label && !actionLabels.has(id)) actionLabels.set(id, label);
    let chords = 0;
    for (const block of blocks) {
      const clause = fieldText(block, "kbExpr") ?? fieldText(block, "when");
      const when = clause ? whenFromExpression(clause) : null;
      const weightText = fieldText(block, "weight") ?? fieldText(region, "weight");
      const weightMatch = weightText ? /^(\d+) \/\* KeybindingWeight\.(.+?) \*\/$/.exec(weightText.trim()) : null;
      const weight = weightMatch ? Number(weightMatch[1]) : null;
      for (const rule of chordRules(block)) {
        const parsed = evaluateKeybinding(rule.raw);
        if (!parsed) continue;
        const chord = chordText(parsed);
        if (!chord) continue;
        chords += 1;
        defaultKeybindings.push({
          command: id,
          label,
          value: parsed.value,
          chord,
          when,
          precondition: preconditionWhen,
          weight,
          platform: rule.platform,
          kind: rule.kind,
          source: file.slice(editorRoot.length + 1),
        });
      }
    }
    if (chords === 0 && label) actionsWithoutKeybinding.add(id);
  }
}

/**
 * One row per rule. Monaco registers the same command twice in a few places, and two
 * files can record the same rule of the same command. The signature is the rule's
 * identity — command, keybinding number, primary/secondary list, platform, clause —
 * and a repeat of it is one row, not two: the page keys a row by command, chord and
 * `when`, so a repeat hands React two children with one key. `precondition`, `weight`,
 * `label` and the source file describe the same live binding and never split a row.
 */
{
  const seen = new Set();
  const unique = [];
  for (const rule of defaultKeybindings) {
    const signature = [rule.command, rule.value, rule.chord, rule.kind, rule.platform, rule.when].join("|");
    if (seen.has(signature)) continue;
    seen.add(signature);
    unique.push(rule);
  }
  defaultKeybindings.length = 0;
  defaultKeybindings.push(...unique);
}

defaultKeybindings.sort((a, b) => (a.command < b.command ? -1 : a.command > b.command ? 1 : a.chord < b.chord ? -1 : 1));

/* ------------------------------------------------------- option schema */

/**
 * Monaco's own option schema, which is also the list of VS Code setting ids this
 * editor really implements. Two shapes in `editorOptions.js`:
 *
 *   `'editor.minimap.enabled': { type: 'boolean', default: defaults.enabled, … }`
 *   `super(52 /* EditorOption.fontSize *\/, 'fontSize', EDITOR_FONT_DEFAULTS.fontSize, { type: 'number', … })`
 *
 * The first is a nested group's row, the second a top-level option. A default is
 * often an expression (`defaults.size`, `EDITOR_FONT_DEFAULTS.fontSize`,
 * `platform.isMacintosh ? 12 : 14`), so the constants around it are resolved here
 * and an unresolvable one is kept as source text (`defaultRaw`) rather than
 * guessed at.
 */
const optionsSource = await read("esm/vs/editor/common/config/editorOptions.js");
const schemaSource = await read("esm/vs/editor/common/config/editorConfigurationSchema.js");

/** `NAME → { prop: source text }` for every object literal const in the sources. */
const constMaps = new Map();
/** `NAME → { prop: string value }` — the const objects that spell setting ids. */
const constStrings = new Map();
for (const { text } of editorSources.concat([{ file: "", text: optionsSource }, { file: "", text: schemaSource }])) {
  for (const match of text.matchAll(/(?:export )?const ([A-Za-z_][A-Za-z0-9_]*) = \{/g)) {
    const body = blockBody(text, match.index + match[0].length - 1);
    if (body === null) continue;
    const map = constMap(body);
    if (!constMaps.has(match[1])) constMaps.set(match[1], map);
    const strings = new Map();
    for (const [key, source] of map) {
      const value = literalValue(source);
      if (typeof value === "string") strings.set(key, value);
    }
    if (!constStrings.has(match[1])) constStrings.set(match[1], strings);
  }
}

/** Resolve a computed schema key (`[unicodeHighlightConfigKeys.ambiguousCharacters]`). */
function resolveConfigKey(expr) {
  const dotted = /^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z0-9_]+)$/.exec(expr);
  if (dotted) {
    const value = constStrings.get(dotted[1])?.get(dotted[2]);
    if (typeof value === "string" && value.startsWith("editor.")) return value;
  }
  for (const strings of constStrings.values()) {
    for (const [key, value] of strings) {
      if (key === expr && value.startsWith("editor.")) return value;
    }
  }
  return null;
}

/** The rows of a group's runtime `defaults` object, for options with no schema row. */
function groupDefaultsRows(name, ctorText) {
  const found = /const defaults = (\{)/.exec(ctorText ?? "");
  if (!found) return [];
  const body = blockBody(ctorText, found.index + found[0].length - 1);
  if (body === null) return [];
  const rows = [];
  for (const match of body.matchAll(/^\s*([A-Za-z0-9_]+):\s*([^\n,]+),?$/gm)) {
    const value = literalValue(match[2]);
    if (value === null) continue;
    rows.push({
      id: `editor.${name}.${match[1]}`,
      type: typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : "string",
      enum: null,
      enumDescriptions: null,
      default: value,
      defaultRaw: `defaults.${match[1]}`,
      minimum: null,
      maximum: null,
      description: null,
    });
  }
  return rows;
}

/** The `EDITOR_FONT_DEFAULTS` object, as a name → literal-value map. */
function constMap(body) {
  const map = new Map();
  if (!body) return map;
  for (const match of body.matchAll(/^\s*(\w+):\s*([^\n]*?),?$/gm)) {
    map.set(match[1], match[2].trim());
  }
  return map;
}
/** Resolve one `NAME.prop`-style expression through the const maps. */
function resolveNamed(expr) {
  const named = /^([A-Z][A-Z0-9_]*)\.([A-Za-z0-9_]+)$/.exec(expr);
  if (named && constMaps.has(named[1]) && constMaps.get(named[1]).has(named[2])) {
    const source = constMaps.get(named[1]).get(named[2]);
    const value = literalValue(source);
    if (value !== null) return { value, raw: expr };
    const ternary = /\?\s*\(?(.*?)\)?\s*:\s*(.+)$/.exec(source);
    if (ternary) {
      const value = literalValue((ternary[2] ?? "").replace(/[)\s]+$/, ""));
      if (value !== null) return { value, raw: `${expr} (platform-dependent)` };
    }
    return { value: null, raw: expr };
  }
  return null;
}

/** Resolve one `default:` expression to a value, plus the text when it is not literal. */
function resolveDefault(expr, ctorText) {
  if (expr === null) return { value: null, raw: null };
  const literal = literalValue(expr);
  if (literal !== null || expr === "null") return { value: literal, raw: expr };
  const named = resolveNamed(expr);
  if (named) return named;
  const defaultsBody = ctorText ? /const defaults = (\{)/.exec(ctorText) : null;
  if (defaultsBody) {
    const body = blockBody(ctorText, defaultsBody.index + defaultsBody[0].length - 1);
    const map = constMap(body);
    const dotted = /^defaults\.([A-Za-z0-9_]+)$/.exec(expr);
    if (dotted && map.has(dotted[1])) {
      const value = literalValue(map.get(dotted[1]));
      return { value, raw: expr };
    }
  }
  return { value: null, raw: expr };
}

/** The text of the constructor that contains `index`, for `const defaults` lookup. */
function constructorTextAt(text, index) {
  const start = text.lastIndexOf("constructor", index);
  return start < 0 ? null : text.slice(start, index);
}

/**
 * The schema's `type` as one word. A JSON-schema type is a string, and a few
 * options spell it as a union (`["array", "null"]`), which the settings page reads
 * as the array it is.
 */
function schemaTypeText(value, enumValues, defaultValue) {
  if (Array.isArray(value)) return value.filter((part) => typeof part === "string").join("|") || "unknown";
  if (typeof value === "string") return value;
  if (enumValues) return "string";
  if (typeof defaultValue === "boolean") return "boolean";
  if (typeof defaultValue === "number") return "number";
  if (Array.isArray(defaultValue)) return "array";
  return "unknown";
}

/**
 * A `localize` call with placeholders becomes an array of the text around each
 * placeholder. A settings page shows one string, so the placeholders are joined
 * with the brace form the source itself uses.
 */
function flattenParts(value) {
  if (!Array.isArray(value)) return value;
  return value.map((part) => (typeof part === "string" ? part : "{}")).join("");
}

/** A schema block's fields, as one row. */
function schemaRow(id, block, defaultExpr) {
  const type = literalValue(fieldText(block, "type"));
  const enumText = fieldText(block, "enum");
  const enumValues = enumText ? (literalValue(enumText) ?? null) : null;
  const descriptions = fieldText(block, "enumDescriptions");
  const enumDescriptionList = descriptions ? splitTopLevel(descriptions).map(localizeText).filter(Boolean).map(flattenParts) : null;
  const resolved = resolveDefault(defaultExpr, constructorTextAt(optionsSource, blockStart.get(id) ?? 0));
  if (Array.isArray(enumValues) && enumValues.length && resolved.value !== null && !enumValues.includes(resolved.value)) {
    // The source states the default as an internal number (`TextEditorMultiCursorModifier.Alt`),
    // not as one of the words the option accepts. Saying so is better than naming a word
    // the source never wrote.
    resolved.value = null;
  }
  const min = literalValue(fieldText(block, "minimum"));
  const max = literalValue(fieldText(block, "maximum"));
  return {
    id,
    type: typeof type === "string" ? type : "unknown",
    enum: Array.isArray(enumValues) ? enumValues : null,
    enumDescriptions: enumDescriptionList && enumDescriptionList.length ? enumDescriptionList : null,
    default: resolved.value,
    defaultRaw: resolved.raw,
    minimum: typeof min === "number" ? min : null,
    maximum: typeof max === "number" ? max : null,
    description: localizeText(fieldText(block, "description")) ?? localizeText(fieldText(block, "markdownDescription")),
  };
}

const optionSchema = new Map();
const blockStart = new Map();

/** The text inside the `(` whose `(` is at `open`. */
function balancedArgs(text, open) {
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
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

const asNumber = (text) => {
  const value = literalValue(text ?? "");
  return typeof value === "number" ? value : null;
};

// Nested groups: `'editor.minimap.enabled': { … }`, and the same rows written as
// a computed key (`[unicodeHighlightConfigKeys.ambiguousCharacters]: { … }`).
for (const match of optionsSource.matchAll(/'?(editor\.[A-Za-z0-9_.]+)'?:\s*\{/g)) {
  const body = blockBody(optionsSource, match.index + match[0].length - 1);
  if (body === null) continue;
  const id = match[1];
  blockStart.set(id, match.index);
  optionSchema.set(id, schemaRow(id, body, fieldText(body, "default")));
}
for (const match of optionsSource.matchAll(/\[\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\]:\s*\{/g)) {
  const id = resolveConfigKey(match[1]);
  if (!id || optionSchema.has(id)) continue;
  const body = blockBody(optionsSource, match.index + match[0].length - 1);
  if (body === null) continue;
  blockStart.set(id, match.index);
  optionSchema.set(id, schemaRow(id, body, fieldText(body, "default")));
}

// Top-level options: `super(N /* EditorOption.x */, 'x', <default>, …, { … })`.
// The schema is the last object-literal argument, and a validator function can
// sit between the default and it (lineHeight), so the arguments are read as a
// list rather than matched as a fixed shape.
for (const match of optionsSource.matchAll(/super\(\s*\d+ \/\* EditorOption\./g)) {
  const args = balancedArgs(optionsSource, match.index + "super(".length - 1);
  if (args === null) continue;
  const parts = splitTopLevel(args);
  const name = parts.map((p) => /^'([A-Za-z][A-Za-z0-9_]*)'$/.exec(p)?.[1]).find(Boolean);
  if (!name) continue;
  const schemaArg = parts.map((p) => p.trim()).filter((p) => p.startsWith("{")).pop();
  const block = schemaArg ? blockBody(schemaArg, 0) : null;
  if (!block) {
    // An option with no schema literal at all (`lineDecorationsWidth`): its name
    // and its default are in the argument list, and that is what the row can say.
    const value = resolveDefault(parts[2] ?? null, constructorTextAt(optionsSource, match.index));
    const id = `editor.${name}`;
    if (!optionSchema.has(id) && (value.value !== null || /^'/.test(parts[2] ?? ""))) {
      blockStart.set(id, match.index);
      optionSchema.set(id, {
        id,
        type: typeof value.value === "boolean" ? "boolean" : typeof value.value === "number" ? "number" : "string",
        enum: null,
        enumDescriptions: null,
        default: value.value,
        defaultRaw: value.raw,
        minimum: null,
        maximum: null,
        description: null,
      });
    }
    continue;
  }
  // A group's own row lists its children as quoted `editor.…` keys; those rows
  // come from the scan above. Its `properties:` children are named by the group.
  const children = topLevelObjects(block).filter((c) => c.name.startsWith("editor."));
  const properties = topLevelObjects(block).find((c) => c.name === "properties");
  const self = topLevelObjects(block).find((c) => c.name === `editor.${name}`);
  if (children.length && self) {
    blockStart.set(`editor.${name}`, match.index);
    optionSchema.set(`editor.${name}`, schemaRow(`editor.${name}`, self.body, fieldText(self.body, "default")));
    continue;
  }
  if (children.length) {
    // A group lists its own rows as `editor.…` keys and, for the rows VS Code
    // names by their short property (`useShadows`), under `properties:`.
    if (properties) {
      for (const child of topLevelObjects(properties.body)) {
        const childId = `editor.${name}.${child.name}`;
        if (optionSchema.has(childId)) continue;
        blockStart.set(childId, match.index);
        optionSchema.set(childId, schemaRow(childId, child.body, fieldText(child.body, "default")));
      }
    }
    for (const fallback of groupDefaultsRows(name, constructorTextAt(optionsSource, match.index))) {
      if (optionSchema.has(fallback.id)) continue;
      blockStart.set(fallback.id, match.index);
      optionSchema.set(fallback.id, fallback);
    }
    continue;
  }
  const id = `editor.${name}`;
  if (optionSchema.has(id)) continue;
  blockStart.set(id, match.index);
  optionSchema.set(id, schemaRow(id, block, fieldText(block, "default") ?? parts[2] ?? null));
  // The group's runtime defaults list every option it accepts, including the ones
  // Monaco gives no settings-schema row (scrollbar `useShadows`). Those are real
  // options of `IEditorOptions`, so the table carries them with their default.
  const ctorText = constructorTextAt(optionsSource, match.index);
  for (const fallback of groupDefaultsRows(name, ctorText)) {
    if (optionSchema.has(fallback.id)) continue;
    blockStart.set(fallback.id, match.index);
    optionSchema.set(fallback.id, fallback);
  }
  if (properties) {
    for (const child of topLevelObjects(properties.body)) {
      const childId = `${id}.${child.name}`;
      if (optionSchema.has(childId)) continue;
      blockStart.set(childId, match.index);
      optionSchema.set(childId, schemaRow(childId, child.body, fieldText(child.body, "default")));
    }
  }
}

/**
 * The option classes that carry their schema in the constructor's argument list
 * instead of a `super(…)` schema object: `new EditorStringEnumOption(133,
 * 'wordWrap', 'off', ['off','on',…], {…})` and its siblings. The default is a
 * string argument, an enum list sits in the same argument list, and the schema
 * (description, minimum, maximum) is the trailing object.
 */
for (const match of optionsSource.matchAll(/new (Editor\w*Option)\((?=\s*\d+ \/\* EditorOption\.)/g)) {
  const open = match.index + match[0].length - 1;
  const argsText = balancedArgs(optionsSource, open);
  if (argsText === null) continue;
  const args = splitTopLevel(argsText);
  const name = /^'([A-Za-z][A-Za-z0-9_]*)'$/.exec(args[1] ?? "")?.[1];
  if (!name) continue;
  const id = `editor.${name}`;
  if (optionSchema.has(id)) continue;
  const schemaArg = args.length > 2 ? args[args.length - 1] : "";
  const schemaBody = schemaArg.trim().startsWith("{") ? blockBody(schemaArg, schemaArg.indexOf("{")) : "";
  const block = schemaBody ?? "";
  let enumValues = null;
  let defaultValue = null;
  for (const arg of args.slice(2)) {
    const parsed = literalValue(arg);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) enumValues = parsed;
    else if (typeof parsed === "string" && defaultValue === null) defaultValue = parsed;
    else if (parsed !== null && defaultValue === null) defaultValue = parsed;
  }
  const resolved = resolveDefault(args[2] ?? null, null);
  blockStart.set(id, match.index);
  optionSchema.set(id, {
    id,
    type: enumValues ? "string" : typeof (defaultValue ?? "") === "boolean" ? "boolean" : typeof (defaultValue ?? "") === "number" ? "number" : "string",
    enum: enumValues,
    enumDescriptions: null,
    default: defaultValue ?? resolved.value,
    defaultRaw: resolved.raw,
    minimum: asNumber(fieldText(block, "minimum") ?? fieldText(block, "min")),
    maximum: asNumber(fieldText(block, "maximum") ?? fieldText(block, "max")),
    description: localizeText(fieldText(block, "description")) ?? localizeText(fieldText(block, "markdownDescription")),
  });
}

/** The workbench-style configuration block: tabSize, detectIndentation, and friends. */
for (const match of schemaSource.matchAll(/'(editor\.[A-Za-z0-9_.]+)':\s*\{/g)) {
  const body = blockBody(schemaSource, match.index + match[0].length - 1);
  if (body === null) continue;
  const id = match[1];
  if (optionSchema.has(id)) continue;
  blockStart.set(id, match.index);
  const enumText = fieldText(body, "enum");
  const enumValues = enumText ? literalValue(enumText) : null;
  const resolved = resolveDefault(fieldText(body, "default"), null);
  optionSchema.set(id, {
    id,
    type: schemaTypeText(literalValue(fieldText(body, "type")), enumValues, resolved.value),
    enum: Array.isArray(enumValues) ? enumValues : null,
    enumDescriptions: null,
    default: resolved.value,
    defaultRaw: resolved.raw,
    minimum: asNumber(fieldText(body, "minimum")),
    maximum: asNumber(fieldText(body, "maximum")),
    description: localizeText(fieldText(body, "markdownDescription")) ?? localizeText(fieldText(body, "description")),
  });
}

/* ------------------------------------------------------------- emit */

const json = (value) => JSON.stringify(value);
const lines = [];
lines.push("/* Generated by scripts/generate-monaco-keys.mjs. Do not edit by hand. */");
lines.push("/*");
lines.push(` * Everything in this file is read out of the installed monaco-editor ${json(version)}: the`);
lines.push(" * key codes and their user-settings labels, the modifier bits, and the chords Monaco");
lines.push(" * binds its own commands to. The generator's header says where each number comes from;");
lines.push(" * `monaco-generated.test.mjs` regenerates the file and fails when it drifts.");
lines.push(" */");
lines.push("");
lines.push(`export const MONACO_VERSION = ${json(version)};`);
lines.push("");
lines.push("/** The modifier bits of a keybinding number (`KeyMod.*`). */");
lines.push("export const KEYMOD_BITS = {");
for (const name of MOD_ORDER) lines.push(`  ${name}: ${keyModBits[name]},`);
lines.push("} as const;");
lines.push("");
lines.push("/** `KeyCode` name → number, from `monaco.d.ts`. */");
lines.push("export const KEYCODE_BY_NAME: Record<string, number> = {");
for (const [name, code] of [...keyCodeByName.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
  lines.push(`  ${json(name)}: ${code},`);
}
lines.push("};");
lines.push("");
lines.push("/** key code number → the `KeyCode` enum name. */");
lines.push("export const KEYCODE_NAME: Record<number, string> = {");
for (const [code, name] of [...keyCodeName.entries()].sort((a, b) => a[0] - b[0])) {
  lines.push(`  ${code}: ${json(name)},`);
}
lines.push("};");
lines.push("");
lines.push("/** key code number → the label a keybindings.json chord uses (`down`, `[`, `Enter`). */");
lines.push("export const KEYCODE_USER_LABEL: Record<number, string> = {");
for (const [code, label] of [...keyCodeUserLabel.entries()].sort((a, b) => a[0] - b[0])) {
  lines.push(`  ${code}: ${json(label)},`);
}
lines.push("};");
lines.push("");
lines.push("/** The `when` clause every keybinding of a command carries, as recorded in the source. */");
lines.push("export interface MonacoDefaultKeybinding {");
lines.push("  readonly command: string;");
lines.push("  readonly label: string | null;");
lines.push("  /** The keybinding number Monaco registers. */");
lines.push("  readonly keybinding: number;");
lines.push("  /** The canonical chord: `mod` is CtrlCmd (⌘ on macOS, Ctrl elsewhere). */");
lines.push("  readonly chord: string;");
lines.push("  readonly when: string | null;");
lines.push("  readonly precondition: string | null;");
lines.push("  readonly weight: number | null;");
lines.push("  /** Set when the chord only exists on one platform. */");
lines.push("  readonly platform: \"win\" | \"linux\" | \"mac\" | null;");
lines.push("  readonly kind: \"primary\" | \"secondary\";");
lines.push("  readonly source: string;");
lines.push("}");
lines.push("");
lines.push("export const MONACO_DEFAULT_KEYBINDINGS: readonly MonacoDefaultKeybinding[] = [");
for (const kb of defaultKeybindings) {
  lines.push("  {");
  lines.push(`    command: ${json(kb.command)}, label: ${kb.label === null ? "null" : json(kb.label)},`);
  lines.push(`    keybinding: ${kb.value}, chord: ${json(kb.chord)}, when: ${kb.when === null ? "null" : json(kb.when)},`);
  lines.push(`    precondition: ${kb.precondition === null ? "null" : json(kb.precondition)}, weight: ${kb.weight ?? "null"},`);
  lines.push(`    platform: ${kb.platform === null ? "null" : json(kb.platform)}, kind: ${json(kb.kind)}, source: ${json(kb.source)},`);
  lines.push("  },");
}
lines.push("];");
lines.push("");
lines.push("/** Every editor action the installed Monaco registers, with the English label it ships. */");
lines.push("export const MONACO_ACTION_LABELS: Record<string, string> = {");
/**
 * A command's title, read off its id.
 *
 * The editor registers its navigation primitives with a constant id and no title
 * of their own (`cursorLeft`, `cursorWordLeftSelect`, `cancelSelection`, …), and
 * those commands own most of the keyboard. A shortcuts page that listed only the
 * actions with a label would hide 67 commands and the chords a reader is most
 * likely to collide with, so the title is spelled from the id — the same way the
 * option rows are titled, and the id is printed under every row.
 */
function titleFromId(id) {
  const last = id.includes(".") ? id.slice(id.lastIndexOf(".") + 1) : id;
  const words = last
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/_/g, " ")
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

for (const rule of defaultKeybindings) {
  if (!actionLabels.has(rule.command)) actionLabels.set(rule.command, titleFromId(rule.command));
}

for (const [id, label] of [...actionLabels.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
  lines.push(`  ${json(id)}: ${json(label)},`);
}
lines.push("};");
lines.push("");
lines.push("/** Commands that ship with no chord, so the list can say \"no default shortcut\". */");
lines.push("export const MONACO_COMMANDS_WITHOUT_DEFAULT_CHORD: readonly string[] = [");
for (const id of [...actionsWithoutKeybinding].sort()) lines.push(`  ${json(id)},`);
lines.push("];");
lines.push("");
lines.push("/** One row of Monaco's own option schema — the settings Monaco really implements. */");
lines.push("export interface MonacoOptionSchema {");
lines.push("  /** The VS Code setting id: `editor.minimap.enabled`. */");
lines.push("  readonly id: string;");
lines.push("  readonly type: string;");
lines.push("  /** The words the option accepts. Monaco spells some of them as booleans or numbers. */");
lines.push("  readonly enum: readonly (string | number | boolean)[] | null;");
lines.push("  readonly enumDescriptions: readonly string[] | null;");
lines.push("  /** The default, when the source states it as a literal. */");
lines.push("  readonly default: string | number | boolean | readonly (string | number | boolean)[] | null;");
lines.push("  /** The default as the source writes it, for the row's note. */");
lines.push("  readonly defaultRaw: string | null;");
lines.push("  readonly minimum: number | null;");
lines.push("  readonly maximum: number | null;");
lines.push("  /** Monaco's own English description of the option. */");
lines.push("  readonly description: string | null;");
lines.push("}");
lines.push("");
lines.push("export const MONACO_OPTION_SCHEMA: readonly MonacoOptionSchema[] = [");
for (const row of [...optionSchema.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
  lines.push("  {");
  lines.push(`    id: ${json(row.id)}, type: ${json(row.type)},`);
  lines.push(`    enum: ${row.enum ? json(row.enum) : "null"},`);
  lines.push(`    enumDescriptions: ${row.enumDescriptions ? json(row.enumDescriptions) : "null"},`);
  lines.push(`    default: ${row.default === null ? "null" : json(row.default)}, defaultRaw: ${row.defaultRaw === null ? "null" : json(row.defaultRaw)},`);
  lines.push(`    minimum: ${row.minimum === null ? "null" : row.minimum}, maximum: ${row.maximum === null ? "null" : row.maximum},`);
  lines.push(`    description: ${row.description === null ? "null" : json(row.description)},`);
  lines.push("  },");
}
lines.push("];");
lines.push("");

await writeFile(outPath, lines.join("\n"));
console.log(`${outPath}: ${version}, ${keyCodeByName.size} key codes, ${defaultKeybindings.length} default keybindings, ${actionLabels.size} actions (${actionsWithoutKeybinding.size} without a chord), ${optionSchema.size} documented options.`);
