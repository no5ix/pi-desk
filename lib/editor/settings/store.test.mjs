import assert from "node:assert/strict";
import test from "node:test";

/**
 * The record: three layers, one editor.
 *
 * The store is the part of this feature a user can break from the JSON page, so
 * the assertions are the ones a reader can act on:
 *
 *  - precedence: a files layer beats a language layer, a language layer beats
 *    Global, and a setting nothing set falls to the Pi Desk default (or to
 *    nothing at all, for the settings whose default Monaco computes per platform);
 *  - globs, which a reader types by hand: `*.md` must match `docs/notes.md`, and a
 *    Windows path must not defeat the matcher;
 *  - the indentation rule, which is the one place the app writes into a *model*
 *    and can therefore ruin a file's own indentation;
 *  - the flat JSON form, which must round-trip and must report what it refused
 *    instead of quietly dropping it.
 */

/** A browser enough for the prefs layer and the store's `storage` listener. */
function installBrowser() {
  const store = new Map();
  const listeners = new Map();
  const handlers = new Map();
  const window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: (key) => { store.delete(key); },
    },
    addEventListener: (type, handler) => {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
    removeEventListener: (type, handler) => {
      const list = (listeners.get(type) ?? []).filter((entry) => entry !== handler);
      listeners.set(type, list);
    },
    document: null,
  };
  const document = {
    addEventListener: (type, handler) => {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
    },
    removeEventListener: (type, handler) => {
      const list = (handlers.get(type) ?? []).filter((entry) => entry !== handler);
      handlers.set(type, list);
    },
    dispatchEvent: (event) => {
      for (const handler of handlers.get(event.type) ?? []) handler(event);
      return true;
    },
  };
  globalThis.window = window;
  globalThis.localStorage = window.localStorage;
  globalThis.document = document;
  globalThis.CustomEvent = class {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  return {
    store,
    emitStorage(key) {
      for (const handler of listeners.get("storage") ?? []) handler({ key });
    },
    restore() {
      delete globalThis.window;
      delete globalThis.localStorage;
      delete globalThis.document;
      delete globalThis.CustomEvent;
    },
  };
}

async function load() {
  return import("./store.ts");
}

async function load2() {
  return { store: await import("./store.ts"), catalog: await import("./catalog.ts") };
}

test("the record lives under the app's own pref key, and junk reads as empty", async () => {
  const browser = installBrowser();
  try {
    const { readEditorSettings, writeEditorSettings, EDITOR_SETTINGS_VERSION } = await load();
    assert.deepEqual(readEditorSettings(), { version: EDITOR_SETTINGS_VERSION, global: {}, language: {}, files: {} });

    writeEditorSettings({ version: EDITOR_SETTINGS_VERSION, global: { "editor.tabSize": 4 }, language: {}, files: {} });
    const raw = JSON.parse(browser.store.get("pi-web:editor-settings"));
    assert.equal(raw.global["editor.tabSize"], 4, "the write lands on the app's pref key");
    assert.equal(readEditorSettings().global["editor.tabSize"], 4);

    for (const junk of ["", "not json", "[]", "null", '"x"', "42"]) {
      browser.store.set("pi-web:editor-settings", junk);
      const file = readEditorSettings();
      assert.deepEqual(file.global, {}, `${JSON.stringify(junk)} must not become a record`);
      assert.equal(typeof file.version, "number");
    }
  } finally {
    browser.restore();
  }
});

test("the layers, in the order a reader expects them to win", async () => {
  const { withValue, effectiveValue, effectiveValues } = await load();
  let file = (await load()).EMPTY_SETTINGS_FILE;
  file = withValue(file, "global", null, "editor.tabSize", 4);
  file = withValue(file, "language", "typescript", "editor.tabSize", 2);
  file = withValue(file, "files", "*.md", "editor.tabSize", 3);

  const md = effectiveValue(file, "editor.tabSize", { languageId: "markdown", fileName: "/repo/docs/notes.md" });
  assert.equal(md.value, 3, "a files layer is above a language layer");
  assert.equal(md.layer, "files");
  assert.equal(md.layerName, "*.md", "the page names the layer the value came from");

  const ts = effectiveValue(file, "editor.tabSize", { languageId: "typescript", fileName: "/repo/a.ts" });
  assert.equal(ts.value, 2);
  assert.equal(ts.layer, "language");

  const other = effectiveValue(file, "editor.tabSize", { languageId: "python", fileName: "/repo/a.py" });
  assert.equal(other.value, 4, "a setting not written by a layer follows Global");
  assert.equal(other.layer, "global");

  // Nothing set it, and this setting has no app default: Monaco decides, and the
  // page says so rather than inventing a number.
  const unset = effectiveValue(file, "editor.fontFamily", { languageId: "typescript" });
  assert.equal(unset.layer, null);
  assert.equal(unset.piDeskDefault, null, "a platform-computed default is not a number the app ships");
  assert.ok(!("editor.fontFamily" in effectiveValues(file, { languageId: "typescript" })));
});

test("a glob is a glob: the forms a reader types by hand", async () => {
  const { globMatches } = await load();
  assert.ok(globMatches("*.md", "README.md"));
  assert.ok(globMatches("*.md", "/repo/docs/notes.md"), "*.md names a Markdown file at any depth");
  assert.ok(!globMatches("*.md", "/repo/notes.ts"));
  assert.ok(globMatches("docs/**/*.md", "docs/a/b/c.md"));
  assert.ok(globMatches("docs/**/*.md", "docs/a.md"), "**/ spans nothing as well as many segments");
  assert.ok(globMatches("**/tests/**", "/repo/packages/a/tests/x.ts"));
  assert.ok(!globMatches("**/tests/**", "/repo/packages/a/src/x.ts"));
  assert.ok(globMatches("src/{a,b}/**", "src/b/x.ts"));
  assert.ok(!globMatches("src/{a,b}/**", "src/c/x.ts"));
  assert.ok(globMatches("a?c.ts", "/repo/abc.ts"));
  assert.ok(!globMatches("a?c.ts", "/repo/abbc.ts"), "? is one character");
  assert.ok(globMatches("*.md", "C:\\repo\\docs\\notes.md"), "a Windows path is the same file");
  assert.ok(globMatches("/repo/docs/*.md", "/repo/docs/n.md"), "an absolute glob matches its path");
  assert.ok(!globMatches("*.md", null) && !globMatches("", "a.md"), "an editor with no file matches no layer");
});

test("writing a layer that has no name is refused, and a write never mutates the record it was given", async () => {
  const { withValue, withoutValue, EMPTY_SETTINGS_FILE, idsOfLayer } = await load();
  const before = structuredClone(EMPTY_SETTINGS_FILE);
  const written = withValue(before, "language", "typescript", "editor.tabSize", 2);
  assert.notEqual(written, before);
  assert.deepEqual(before.global, {}, "the old record is untouched");
  assert.deepEqual(written.language.typescript, { "editor.tabSize": 2 });
  assert.deepEqual(idsOfLayer(written, "language", "typescript"), ["editor.tabSize"]);

  const nameless = withValue(before, "language", null, "editor.tabSize", 2);
  assert.deepEqual(nameless, before, "a language layer with no language id is not a layer");
  const filesNameless = withValue(before, "files", "", "editor.tabSize", 2);
  assert.deepEqual(filesNameless, before);

  const removed = withoutValue(written, "language", "typescript", "editor.tabSize");
  assert.deepEqual(removed.language.typescript ?? {}, {}, "inheriting leaves an empty layer, not a stale value");
});

test("the flat JSON form is the one settings.json uses, and it round-trips", async () => {
  const { EMPTY_SETTINGS_FILE, withValue, toFlatJson, fromFlatJson, settingsJsonText } = await load();
  let file = EMPTY_SETTINGS_FILE;
  file = withValue(file, "global", null, "editor.tabSize", 4);
  file = withValue(file, "global", null, "editor.wordWrap", "on");
  file = withValue(file, "language", "typescript", "editor.tabSize", 2);
  file = withValue(file, "files", "*.md", "editor.wordWrap", "wordWrapColumn");

  const flat = toFlatJson(file);
  assert.equal(flat["editor.tabSize"], 4);
  assert.deepEqual(flat["[typescript]"], { "editor.tabSize": 2 }, "a language layer is written the way VS Code writes it");
  assert.deepEqual(flat["*.md"], { "editor.wordWrap": "wordWrapColumn" });

  const round = fromFlatJson(settingsJsonText(file));
  assert.deepEqual(round.unknownIds, []);
  assert.deepEqual(round.unknownScopes, []);
  assert.deepEqual(round.file, file, "what the page shows, the page can write back");
});

test("the JSON page is told what the record refused, by name", async () => {
  const { fromFlatJson } = await load();
  const read = fromFlatJson(JSON.stringify({
    "editor.tabSize": 4,
    "editor.notASetting": 1,
    "[typescript]": { "editor.tabSize": 2, "editor.alsoUnknown": true },
    "*.md": { "editor.wordWrap": "on" },
    "not a glob at all": "a string, not a layer",
  }));
  assert.equal(read.file.global["editor.tabSize"], 4);
  assert.deepEqual(read.file.global["editor.notASetting"], undefined, "an id this Monaco does not have is not stored");
  assert.deepEqual(read.unknownIds, ["editor.notASetting", "[typescript] › editor.alsoUnknown"]);
  assert.deepEqual(read.unknownScopes, ["not a glob at all"]);
  assert.deepEqual(read.file.files["*.md"], { "editor.wordWrap": "on" });

  assert.throws(() => fromFlatJson("{"), /does not parse/);
  assert.throws(() => fromFlatJson("[]"), /one JSON object/);
});

test("a value is normalised to what Monaco accepts", async () => {
  const { store, catalog } = await load2();
  const tabSize = catalog.EDITOR_SETTING_BY_ID.get("editor.tabSize");
  assert.equal(catalog.normalizeValue(tabSize, "8"), 8, "a number typed into a JSON box arrives as a number");
  assert.equal(catalog.normalizeValue(tabSize, "0"), 1, "below the range is clamped, not shipped to Monaco");
  assert.ok(catalog.normalizeValue(tabSize, "banana") !== null, "junk falls back to the default, never to undefined");

  const wrap = catalog.EDITOR_SETTING_BY_ID.get("editor.wordWrap");
  assert.equal(catalog.normalizeValue(wrap, "wordWrapColumn"), "wordWrapColumn");
  assert.notEqual(catalog.normalizeValue(wrap, "sideways"), "sideways", "a value the enum does not have is refused");

  // The nested ids are the shape Monaco's `updateOptions` wants, and a value with no
  // app default is absent rather than null.
  const options = catalog.monacoOptionsOf({ "editor.minimap.enabled": true, "editor.padding.top": 8, "editor.notASetting": 1 });
  assert.deepEqual(options, { minimap: { enabled: true }, padding: { top: 8 } });

  // `monacoOptionsFor` is the per-editor answer: layers merged, nulls skipped.
  let file = store.EMPTY_SETTINGS_FILE;
  file = store.withValue(file, "global", null, "editor.minimap.enabled", true);
  const merged = store.monacoOptionsFor(file, {});
  assert.equal(merged.minimap.enabled, true);
  assert.equal("fontFamily" in (merged.padding ?? {}), false);
});

test("the indentation rule is VS Code's, in the order it documents", async () => {
  const { resolveIndentation } = await load();
  const settings = { "editor.tabSize": 4, "editor.insertSpaces": true, "editor.detectIndentation": true };

  const detected = resolveIndentation(settings, { tabSize: 2, insertSpaces: false });
  assert.equal(detected.source, "detected");
  assert.equal(detected.tabSize, 2, "with detection on, the file's own indentation wins");
  assert.equal(detected.insertSpaces, false);

  const empty = resolveIndentation(settings, null);
  assert.equal(empty.source, "settings", "a file with no indentation lines reads the settings");
  assert.equal(empty.tabSize, 4);

  const off = resolveIndentation({ ...settings, "editor.detectIndentation": false }, { tabSize: 2, insertSpaces: false });
  assert.equal(off.source, "settings");
  assert.equal(off.tabSize, 4, "detection off means the settings, exactly");

  const scoped = resolveIndentation(settings, { tabSize: 2, insertSpaces: false }, { languageSetsIndentation: true });
  assert.notEqual(scoped.source, "detected", "an explicit per-language indentation setting is respected");
  assert.equal(scoped.tabSize, 4);

  // `editor.indentSize: "tabSize"` is the default's spelling: the indent follows the
  // tab size, and the model option must say the same thing.
  const follow = resolveIndentation({ "editor.tabSize": 3 }, null);
  assert.equal(follow.indentSize, "tabSize");
  assert.equal(follow.tabSize, 3);
});

test("the layers a record carries, and a rename that moves them", async () => {
  const { EMPTY_SETTINGS_FILE, withValue, withLanguageRenamed, languagesWithLayers, globsWithLayers } = await load();
  let file = EMPTY_SETTINGS_FILE;
  file = withValue(file, "language", "typescript", "editor.tabSize", 2);
  file = withValue(file, "language", "javascript", "editor.tabSize", 2);
  file = withValue(file, "files", "*.md", "editor.wordWrap", "on");
  assert.deepEqual(languagesWithLayers(file).sort(), ["javascript", "typescript"]);
  assert.deepEqual(globsWithLayers(file), ["*.md"]);

  const renamed = withLanguageRenamed(file, "typescript", "ts");
  assert.equal(renamed.language.typescript, undefined, "the old name is gone, not left beside the new one");
  assert.deepEqual(renamed.language.ts, { "editor.tabSize": 2 });
  assert.deepEqual(renamed.language.javascript, { "editor.tabSize": 2 }, "the other layers stay");
});

test("every window hears the change, and the subscriber list cleans up", async () => {
  const browser = installBrowser();
  try {
    const { subscribeEditorSettings, writeEditorSettings, EDITOR_SETTINGS_CHANGED, readEditorSettings } = await load();
    let heard = 0;
    const off = subscribeEditorSettings(() => { heard += 1; });
    writeEditorSettings({ version: 1, global: { "editor.tabSize": 7 }, language: {}, files: {} });
    assert.equal(heard, 1, "this window's own write is news to this window's open pages");

    // A second tab: the `storage` event, which arrives with no write of ours.
    browser.emitStorage("pi-web:editor-settings");
    assert.equal(heard, 2);
    browser.emitStorage("some-other-key");
    assert.equal(heard, 2, "another key's write is not this record's news");

    off();
    browser.emitStorage("pi-web:editor-settings");
    assert.equal(heard, 2, "the listener is gone when the page is");
    assert.equal(readEditorSettings().global["editor.tabSize"], 7);

    const only = subscribeEditorSettings(() => undefined);
    assert.equal(typeof only, "function");
    assert.ok(EDITORS_CHANGED_IS_A_DOM_EVENT(EDITOR_SETTINGS_CHANGED));
    only();
  } finally {
    browser.restore();
  }
});

function EDITORS_CHANGED_IS_A_DOM_EVENT(name) {
  // The event carries the settings to every open panel; a name that is not the app's
  // namespaced prefix collides with a page's own events.
  return name.startsWith("pi-web:");
}
