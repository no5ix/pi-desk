import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { APP_GRAMMARS } from "../lib/editor/app-grammars.ts";

const root = new URL("..", import.meta.url);
const source = fs.readFileSync(new URL("./CodeEditor.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const languageSource = fs.readFileSync(new URL("../lib/editor/language.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** The language ids `lib/editor/language.ts` can answer with. */
const languageIds = [...new Set([...languageSource.matchAll(/:\s*"([a-z][a-z0-9]*)"/g)].map((match) => match[1]))];

/** The languages Monaco ships a tokenizer module for. */
const basicLanguagesDir = path.join(root.pathname, "node_modules/monaco-editor/esm/vs/basic-languages");
const tokenized = fs.readdirSync(basicLanguagesDir).filter((dir) =>
  fs.existsSync(path.join(basicLanguagesDir, dir, `${dir}.contribution.js`)),
);

/** The ids the editor's own map loads on demand, with the module each names: a
 *  key is what a file asks for, and the module is what answers. They differ for
 *  `c`, which `cpp.contribution` registers under its own id. */
const mapBlock = source.slice(source.indexOf("const LANGUAGE_LOADERS"), source.indexOf("const LANGUAGES_WITHOUT_TOKENIZER"));
const mapped = [...mapBlock.matchAll(/^\s{2}"?([a-z][a-z0-9-]*)"?: \(\) => import\("monaco-editor\/esm\/vs\/basic-languages\/([a-z][a-z0-9-]*)\//gm)]
  .map((match) => ({ id: match[1], module: match[2] }));
const mappedIds = mapped.map((entry) => entry.id);

/** The ids this app tokenizes itself, because Monaco ships no module for them. */
const appGrammarIds = Object.keys(APP_GRAMMARS);

/**
 * One tokenizer per file, not 32 per panel.
 *
 * The editor loads `editor.api` + `editor.all` and the languages lazily. It used
 * to load `basic-languages/monaco.contribution` — every tokenizer Monaco ships —
 * before creating the first editor: 445 KB of minified JavaScript for a panel
 * that opens one `.py` file (measured: `npm run bench:editor`; a tokenizer is
 * 1–21 KB).
 *
 * The map is the trade: a literal `import()` per language, so the bundler emits
 * one chunk per language and the browser fetches the one it needs. Two things can
 * rot it, and both are asserted here: a language `lib/editor/language.ts` names
 * that the map never learned, and a no-tokenizer id that grew a module
 * upstream — each of those is a file drawn in the editor's default ink.
 *
 * The third set is `lib/editor/app-grammars.ts`: the ids Monaco has no grammar
 * for at all, which the app writes and the palette paints. `plaintext` is the
 * only id allowed to have no grammar behind it, and the last test below says why
 * that list cannot grow in silence.
 */
test("every language the panel maps has a tokenizer of its own", () => {
  assert.ok(mapped.length >= 30, `the map names the languages (${mapped.length})`);
  const expected = tokenized.filter((id) => languageIds.includes(id)).sort();
  assert.deepEqual(
    expected.filter((id) => !mappedIds.includes(id)),
    [],
    "a language `lib/editor/language.ts` answers with, and Monaco ships a tokenizer for, must be in the editor's map",
  );
  assert.deepEqual(
    mapped.filter((entry) => !tokenized.includes(entry.module)),
    [],
    "the map names no module that does not exist",
  );
  assert.deepEqual(mappedIds, [...new Set(mappedIds)], "no language twice");
  assert.deepEqual(
    appGrammarIds.filter((id) => mappedIds.includes(id)),
    [],
    "a language the app tokenizes is not also asked of Monaco — the app's grammar is the one that paints",
  );
});

test("every language the panel can answer with has a grammar behind it", () => {
  // The rule the two views of one file rest on. The read view (Prism) colours a
  // file whose language it knows; the `Edit` panel colours a file whose language
  // it can tokenize. An id with neither is the flat-ink case this fork kept
  // hitting: a `package.json` opened in `Edit` in one colour, and the same file
  // in `Source` in five. `plaintext` is the one allowed answer with no grammar,
  // because a file with no language has nothing to colour.
  const ungrammared = languageIds.filter((id) =>
    id !== "plaintext"
    && !tokenized.includes(id)
    && !mappedIds.includes(id)
    && !appGrammarIds.includes(id));
  assert.deepEqual(ungrammared, [], "a language the panel names must be tokenized by Monaco, by the map, or by an app grammar");
});

test("the languages with no grammar at all are named, not guessed", () => {
  // The list's own literal, to its closing bracket. Slicing to the next `const` used to
  // be enough; the editor now keeps a second list between the two (the internal
  // registration ids the language menu hides), and a slice that runs past the array
  // asserts the menu's rules with the tokenizer's list.
  const start = source.indexOf("const LANGUAGES_WITHOUT_TOKENIZER");
  const block = source.slice(start, source.indexOf("]);", start) + 3);

  const listed = [...block.matchAll(/"([a-z][a-z0-9]*)"/g)].map((match) => match[1]);
  assert.ok(listed.includes("plaintext"), "plain text asks for nothing");
  for (const id of listed) {
    assert.ok(!tokenized.includes(id), `${id} has no basic-language module, which is why it is listed`);
    assert.ok(!appGrammarIds.includes(id), `${id} has an app grammar, so it is not in this list`);
    assert.ok(languageIds.includes(id) || id === "plaintext", `${id} is a language the panel can answer with`);
  }
  // A tokenizer added upstream belongs in the map, not in this list.
  for (const id of languageIds.filter((id) =>
    !tokenized.includes(id) && !appGrammarIds.includes(id) && !mappedIds.includes(id))) {
    assert.ok(listed.includes(id), `${id} has no tokenizer and must be listed, so the whole set is not loaded for it`);
  }
});

test("the whole set is the fallback, never the opening", () => {
  // The registration is keyed per language and shared. Two editors of one language used
  // to await two registrations at the same time, and a record that stored only success
  // marked a grammar that had failed as registered: the file stayed in the editor's
  // default ink for the whole page, and a reload was the only cure.
  assert.match(source, /const languageRegistrations = new Map<string, Promise<void>>\(\);/,
    "one registration per language, awaited by everyone who asks for it");
  const at = source.indexOf("async function registerLanguageTokenizer");
  const loader = source.slice(at, source.indexOf("function loadMonaco("));
  assert.ok(loader.length > 300, "the registration's body is in the file");
  assert.match(loader, /const grammar = appGrammarFor\(language\);/, "a language the app tokenizes is registered first");
  assert.match(loader, /await registerAppGrammarForLanguage\(grammar\);/, "the app's own grammar, awaited");
  // A grammar that fails leaves the file readable, and the next editor tries again: the
  // failure is caught where the registration is keyed, and the key goes with it.
  assert.match(source, /const request = registerLanguageTokenizer\(language\)\.catch\(\(\) => \{/,
    "a registration that fails is caught, so the editor still opens the file");
  assert.match(source, /if \(languageRegistrations\.get\(language\) === request\) languageRegistrations\.delete\(language\);/,
    "and it is forgotten, so the next editor of that language asks again");
  assert.match(loader, /const load = LANGUAGE_LOADERS\[language\];/, "the file's language first");
  assert.match(loader, /if \(LANGUAGES_WITHOUT_TOKENIZER\.has\(language\)\) return;/, "a language with no tokenizer asks for nothing");
  assert.match(loader, /await import\("monaco-editor\/esm\/vs\/basic-languages\/monaco\.contribution"\);/,
    "an unknown id falls back to the whole set, exactly as before");
  const importCount = (source.match(/basic-languages\/monaco\.contribution/g) ?? []).length;
  // Two sites name the whole set, and neither is the opening. The loader's is the
  // fallback for an id the map never learned. The language menu's is a reader asking for
  // the catalog to pick a mode from — a click, after the editor has painted with the
  // file's own tokenizer. What must stay true is that opening a file never pulls the set.
  assert.equal(importCount, 2, "the whole set: the loader's fallback, and the menu's catalog on a click");
  const menu = source.slice(source.indexOf("async function listMenuLanguages"), source.indexOf("const loadedLanguages"));
  assert.match(menu, /await import\("monaco-editor\/esm\/vs\/basic-languages\/monaco\.contribution"\)\.catch\(\(\) => \{\}\);/,
    "the menu's import cannot break the menu: a catalog that fails to load is an empty list, not a dead editor");
  assert.match(menu, /if \(!isMenuLanguage\(info\.id\)\) continue;/, "and the menu filters what it lists");
  const gate = source.slice(source.indexOf("function isMenuLanguage"), source.indexOf("function modelUri"));
  assert.match(gate, /!INTERNAL_LANGUAGE_IDS\.has\(id\)/,
    "the gate hides the registration ids — `inm`, `scm` and the rest are not modes a reader picks");
  assert.match(source, /monaco = await loadMonaco\(language\);/, "the editor is created with the file's language");
  // The catch moved from inside the loader to the key the registration is stored under,
  // and that is the stronger shape: every failure path — the app's grammar, a language
  // module, the whole set — is covered by the one catch, the promise it produces is the
  // one every editor of that language awaits, and the key is dropped so the next editor
  // asks again.
  assert.match(source, /const request = registerLanguageTokenizer\(language\)\.catch\(\(\) => \{[\s\S]{0,220}languageRegistrations\.delete\(language\);/,
    "a tokenizer that fails to load leaves the file readable, and is tried again");
  assert.match(source, /return monacoPromise\.then\(\(monaco\) => loadLanguageTokenizer\(language\)\.then\(\(\) => monaco\)\);/,
    "and a tokenizer's failure never takes the editor down: the chain answers with Monaco");
});

test("the contributions and the tokenizer arrive together, not in a queue", () => {
  const loader = source.slice(source.indexOf("const monaco = await import"), source.indexOf("if (!configured)"));
  assert.match(loader, /await Promise\.all\(\[\s*import\("monaco-editor\/esm\/vs\/editor\/editor\.all"\),\s*loadLanguageTokenizer\(language\),\s*\]\);/,
    "the editor's features and the file's language are two independent modules, fetched in one round trip");
  assert.ok(
    !/await import\("monaco-editor\/esm\/vs\/editor\/editor\.all"\);\s*\n\s*await loadLanguageTokenizer\(language\);/.test(source),
    "one after the other is the waterfall this replaces: an editor waited for two fetches to paint",
  );
  assert.match(source, /const monaco = await import\("monaco-editor\/esm\/vs\/editor\/editor\.api"\);\s*\n\s*\/\/[^\n]*\n[\s\S]*?await Promise\.all\(/,
    "the api still comes first: the contributions and the tokenizer are its consumers");
});
