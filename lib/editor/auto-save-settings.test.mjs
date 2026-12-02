import assert from "node:assert/strict";
import test from "node:test";

/**
 * The app's auto save switch, as a store.
 *
 * What this pins is the store, not the machine: the key it persists under, the
 * default a fresh browser gets, the values that count (only the two words this
 * file writes — everything else is the default, never a guessed off), and who gets
 * told when it moves. The machine's half, the writes the switch shuts and the press
 * it never shuts, is pinned in `lib/editor/auto-save.test.mjs`; the viewer's half,
 * that a closing tab does not flush a path-backed document with the switch off, is
 * pinned in `components/FileViewer.auto-save.test.mjs`.
 */

/** A browser enough for the prefs layer and the store's `storage` listener. */
function installBrowser() {
  const store = new Map();
  const listeners = new Map();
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
      const list = listeners.get(type) ?? [];
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
      listeners.set(type, list);
    },
  };
  globalThis.window = window;
  globalThis.localStorage = window.localStorage;
  return {
    store,
    /** One window writing the key, as a second window's tab does. */
    emitStorage(key) {
      for (const handler of listeners.get("storage") ?? []) handler({ key });
    },
    restore() {
      delete globalThis.window;
      delete globalThis.localStorage;
    },
  };
}

const KEY = "pi-web:editor-auto-save";
const load = () => import("./auto-save-settings.ts");

test("the switch persists under the app's own pref key, and a read agrees with the write", async () => {
  const browser = installBrowser();
  try {
    const { readEditorAutoSave, writeEditorAutoSave, DEFAULT_EDITOR_AUTO_SAVE } = await load();
    assert.equal(DEFAULT_EDITOR_AUTO_SAVE, true, "the app has always saved itself, so that is a fresh browser's value");
    assert.equal(readEditorAutoSave(), true, "with nothing stored, the editor saves itself");

    writeEditorAutoSave(false);
    assert.equal(browser.store.get(KEY), "false", "the write lands on the app's pref key");
    assert.equal(readEditorAutoSave(), false);

    writeEditorAutoSave(true);
    assert.equal(browser.store.get(KEY), "true");
    assert.equal(readEditorAutoSave(), true);
  } finally {
    browser.restore();
  }
});

test("a value that is not the switch — an old build's, a hand-edited one — reads as the default", async () => {
  const browser = installBrowser();
  try {
    const { readEditorAutoSave, parseEditorAutoSave } = await load();
    assert.equal(parseEditorAutoSave("true"), true);
    assert.equal(parseEditorAutoSave("false"), false);
    for (const junk of ["", "off", "0", "1", "AUTO", null, undefined]) {
      assert.equal(parseEditorAutoSave(junk), true, `${JSON.stringify(junk)} is not the switch, so it is not an off`);
    }
    for (const junk of ["off", "", "1"]) {
      browser.store.set(KEY, junk);
      assert.equal(readEditorAutoSave(), true, `stored ${JSON.stringify(junk)} leaves the editor saving itself`);
    }
  } finally {
    browser.restore();
  }
});

test("a write tells every watcher, and the pref moves first", async () => {
  const browser = installBrowser();
  try {
    const { readEditorAutoSave, writeEditorAutoSave, subscribeEditorAutoSave, editorAutoSaveListenerCount } = await load();
    const seen = [];
    const page = () => seen.push(`page:${readEditorAutoSave()}`);
    const offPage = subscribeEditorAutoSave(page);
    assert.equal(editorAutoSaveListenerCount(), 1, "the page that draws the switch is listening");

    writeEditorAutoSave(false);
    assert.deepEqual(seen, ["page:false"], "the watcher reads back the value the write just stored, not the one before it");

    seen.length = 0;
    offPage();
    assert.equal(editorAutoSaveListenerCount(), 0, "an unmounted page stops listening");
    writeEditorAutoSave(true);
    assert.deepEqual(seen, [], "the page that unmounted is not told");
  } finally {
    browser.restore();
  }
});

test("a second window's flip reaches this window's page", async () => {
  const browser = installBrowser();
  try {
    const { readEditorAutoSave, subscribeEditorAutoSave } = await load();
    let notified = 0;
    const off = subscribeEditorAutoSave(() => { notified += 1; });
    // Another window wrote the key: localStorage changed, this window's memory did not.
    browser.store.set(KEY, "false");
    browser.emitStorage(KEY);
    assert.equal(notified, 1, "the other window's flip wakes this window's switch");
    assert.equal(readEditorAutoSave(), false);

    notified = 0;
    browser.emitStorage("pi-web:editor-settings");
    assert.equal(notified, 0, "the Monaco record moving does not repaint this switch");
    off();
  } finally {
    browser.restore();
  }
});

test("the switch is not a Monaco option, so it is not a key of the record", async () => {
  // The reason this store exists beside `lib/editor/settings/store.ts`: that record
  // keeps to ids Monaco documents, and the JSON page writes them. A switch with no
  // Monaco id inside it would be a key the page shows, the JSON carries, and no
  // editor can act on — the setting that silently does nothing.
  const { readEditorAutoSave } = await load();
  const { EDITOR_SETTING_BY_ID } = await import("./settings/catalog.ts");
  assert.equal(typeof readEditorAutoSave, "function");
  for (const id of ["files.autoSave", "piWeb.autoSave", "editor.autoSave"]) {
    assert.equal(EDITOR_SETTING_BY_ID.has(id), false, `${id} is not a Monaco option, so the record must not carry it`);
  }
});
