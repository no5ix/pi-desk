import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import test from "node:test";
import { APP_GRAMMARS } from "./app-grammars.ts";
import { languageForPath } from "./language.ts";
import { ayuMonokaiMonacoRules } from "./ayu-monokai.ts";

/**
 * The `Edit` panel's own grammars, and the palette that paints them.
 *
 * One file, two views: `Source` is coloured by Prism, `Edit` by Monaco. Monaco
 * ships no grammar for `json`, `diff`, `makefile`, `erlang`, `groovy` or `vim`,
 * and the app's own grammars (`lib/editor/app-grammars.ts`) fill that gap. A
 * grammar that paints a scope the palette has no rule for draws the editor's
 * default ink, which is the exact disagreement the grammars exist to end — so
 * that is what is asserted here, against the generated theme and the CSS tokens,
 * not against a screenshot.
 */

const CSS = readFileSync("app/native-theme.css", "utf8");

/** The dark palette block, found by the page colour that names it (the file is
 *  long, and `:root` and `html.dark` repeat across it). */
function darkBlock() {
  const at = CSS.indexOf("--editor-bg: #1e1e1e");
  assert.notEqual(at, -1, "app/native-theme.css declares the dark palette");
  const open = CSS.lastIndexOf("{", at);
  let depth = 0;
  for (let i = open; i < CSS.length; i += 1) {
    if (CSS[i] === "{") depth += 1;
    if (CSS[i] === "}" && (depth -= 1) === 0) return CSS.slice(open, i);
  }
  assert.fail("unbalanced dark palette block");
}
const DARK = darkBlock();
const darkToken = (name) => {
  const match = DARK.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,8})`));
  assert.ok(match, `the dark palette declares --${name}`);
  return match[1].toUpperCase();
};

/** The scopes one grammar emits, fully qualified with its `tokenPostfix`. */
function scopesOf(grammar) {
  const scopes = new Set();
  const collect = (action) => {
    if (typeof action === "string") {
      scopes.add(action);
      return;
    }
    if (!action || typeof action !== "object") return;
    // An array action is one action per capture group — a JSON key and the colon
    // after it, painted by different rules.
    if (Array.isArray(action)) {
      for (const part of action) collect(part);
      return;
    }
    if (typeof action.token === "string") scopes.add(action.token);
    for (const branch of Object.values(action.cases ?? {})) collect(branch);
  };
  for (const rules of Object.values(grammar.monarch.tokenizer)) {
    for (const rule of rules) collect(rule[1]);
  }
  return [...scopes]
    .filter((scope) => scope && !scope.startsWith("@"))
    .map((scope) => `${scope}${grammar.monarch.tokenPostfix}`);
}

/** Does the theme paint this scope? Monaco matches a token's scope by prefix, so
 *  a rule for `property` reaches `property.quote.json`; nothing at all leaves it
 *  the editor's default ink. */
const ruleTokens = ayuMonokaiMonacoRules.map((rule) => rule.token);
function paints(scope) {
  const parts = scope.split(".");
  for (let end = parts.length; end >= 1; end -= 1) {
    if (ruleTokens.includes(parts.slice(0, end).join("."))) return true;
  }
  return false;
}
/**
 * The colour Monaco gives a scope: an exact rule, because a Monarch token's
 * scopes are the token type split on dots (`string.quote.json` arrives as
 * `string.quote.json`, `string.quote`, `string`), and a theme rule answers a
 * scope of that list — never a prefix of the joined name. A scope with no rule is
 * the editor's default ink.
 */
const ruleColourOf = (scope) => {
  const exact = ayuMonokaiMonacoRules.find((rule) => rule.token === scope);
  return exact ? exact.foreground.toUpperCase() : null;
};

test("every grammar is registered under the id the panel answers with", () => {
  // Monaco ships a tokenizer for these directories. An id it also owns would be
  // painted twice, by two palettes, and Monaco's own is not this app's.
  const monacoLanguages = readdirSync("node_modules/monaco-editor/esm/vs/basic-languages")
    .filter((dir) => existsSync(`node_modules/monaco-editor/esm/vs/basic-languages/${dir}/${dir}.contribution.js`));
  for (const [key, grammar] of Object.entries(APP_GRAMMARS)) {
    assert.equal(grammar.id, key, "Monaco looks a grammar up by id, so the key is the id");
    assert.equal(grammar.monarch.tokenPostfix, `.${key}`, "the scopes are namespaced by the language");
    assert.ok(Object.keys(grammar.monarch.tokenizer).includes("root"), "every grammar starts in root");
    assert.ok(!monacoLanguages.includes(key), `${key} is Monaco's own language, not a grammar this app adds`);
  }
});

test("every scope an app grammar paints has a rule in the generated theme", () => {
  const unthemed = [];
  for (const grammar of Object.values(APP_GRAMMARS)) {
    for (const scope of scopesOf(grammar)) {
      if (!paints(scope)) unthemed.push(`${grammar.id}: ${scope}`);
    }
  }
  assert.deepEqual(
    unthemed,
    [],
    "a scope with no palette rule is drawn in the editor's default ink — the flat colour the grammars exist to end",
  );
});

test("the Edit panel paints a JSON file in the palette the Source view uses", () => {
  // `package.json` is the file that started this: five colours in `Source`, one
  // in `Edit`. Each role is checked against the CSS token the read view paints,
  // so the two views are pinned to one palette and not merely to "some colour".
  const cases = [
    ["property.json", "code-property"],
    ["string.json", "code-string"],
    ["string.quote.json", "code-string"],
    ["number.json", "code-constant"],
    ["constant.language.json", "code-constant"],
  ];
  for (const [scope, token] of cases) {
    assert.equal(ruleColourOf(scope), darkToken(token), `${scope} is the ${token} of the palette`);
  }
});

test("a patch in the Edit panel is the palette's added and removed ink", () => {
  assert.equal(ruleColourOf("inserted.diff"), darkToken("code-inserted"));
  assert.equal(ruleColourOf("deleted.diff"), darkToken("code-deleted"));
  assert.equal(ruleColourOf("changed.diff"), darkToken("code-changed"));
});

test("the roles the other grammars paint are the palette's roles", () => {
  // A function name is the palette's function amber (Monaco spells it
  // `identifier`), a class or a scope is its type blue, a keyword its orange.
  assert.equal(ruleColourOf("identifier.erlang"), darkToken("code-function"));
  assert.equal(ruleColourOf("identifier.groovy"), darkToken("code-function"));
  assert.equal(ruleColourOf("identifier.vim"), darkToken("code-function"));
  assert.equal(ruleColourOf("identifier.makefile"), darkToken("code-function"));
  assert.equal(ruleColourOf("annotation.groovy"), darkToken("code-function"));
  assert.equal(ruleColourOf("keyword.groovy"), darkToken("code-keyword"));
  assert.equal(ruleColourOf("type.groovy"), darkToken("code-type"));
  assert.equal(ruleColourOf("type.vim"), darkToken("code-type"));
  assert.equal(ruleColourOf("type.makefile"), darkToken("code-type"));
  assert.equal(ruleColourOf("number.erlang"), darkToken("code-constant"));
});

test("the extensions the panel maps reach a grammar", () => {
  // `lib/editor/language.ts` picks the id from the path; the registration must
  // know the same extensions, so Monaco's own idea of a file and the app's agree.
  const cases = [
    "package.json", "tsconfig.jsonc", "events.jsonl",
    "feature.diff", "0001-fix.patch",
    "Makefile", "rules.mk",
    "server.erl", "include.hrl",
    "build.gradle", "Service.groovy",
    ".vimrc", "plugin.vim",
  ];
  const byExtension = new Map();
  for (const grammar of Object.values(APP_GRAMMARS)) {
    for (const extension of grammar.extensions) byExtension.set(extension, grammar.id);
  }
  for (const file of cases) {
    const id = languageForPath(file);
    assert.ok(Object.hasOwn(APP_GRAMMARS, id), `${file} is answered with "${id}", which has a grammar`);
    const base = file.toLowerCase();
    const extension = base.includes(".") ? `.${base.split(".").pop()}` : null;
    if (extension && byExtension.get(extension) !== id) {
      assert.fail(`${file}: the panel maps "${extension}" to ${id}, and the ${byExtension.get(extension) ?? "no"} grammar registers it`);
    }
  }
});
