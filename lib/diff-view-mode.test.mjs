import assert from "node:assert/strict";
import test from "node:test";

/**
 * The app's diff display mode, as a store.
 *
 * The bug this file was written for: picking `Split` did not change what the
 * diff views painted. The setting was written, and the file panel's Diff tab
 * and the Git view's diffs kept their own layout, because each renderer decided
 * its layout for itself — the pref had exactly one reader, the chat's patch
 * cards. So the assertions here are about the store the setting actually is:
 * the key it persists under, the default, who gets told when it changes, and
 * the narrow-window clamp every renderer shares.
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

async function load() {
  return import("./diff-view-mode.ts");
}

test("the mode persists under the app's own pref key, and a fresh read agrees with the write", async () => {
  const browser = installBrowser();
  try {
    const { readDiffViewMode, writeDiffViewMode, DEFAULT_DIFF_VIEW_MODE } = await load();
    assert.equal(DEFAULT_DIFF_VIEW_MODE, "split", "two columns are the app's default");
    assert.equal(readDiffViewMode(), DEFAULT_DIFF_VIEW_MODE, "with nothing stored, the default is what a diff paints in");

    writeDiffViewMode("unified");
    assert.equal(browser.store.get("pi-diff-view-mode"), "unified", "the write lands on the app's pref key");
    assert.equal(readDiffViewMode(), "unified");

    writeDiffViewMode("split");
    assert.equal(browser.store.get("pi-diff-view-mode"), "split");
    assert.equal(readDiffViewMode(), "split");
  } finally {
    browser.restore();
  }
});

test("a value that is not a mode — an old build's, a hand-edited one, private mode — reads as the default", async () => {
  const browser = installBrowser();
  try {
    const { readDiffViewMode, writeDiffViewMode, DEFAULT_DIFF_VIEW_MODE } = await load();
    for (const junk of ["stacked", "", "SPLIT", "0", "true"]) {
      browser.store.set("pi-diff-view-mode", junk);
      assert.equal(readDiffViewMode(), DEFAULT_DIFF_VIEW_MODE, `${JSON.stringify(junk)} is not a layout`);
    }
    // A write of a non-mode is refused, so a bad value can never reach the store.
    browser.store.delete("pi-diff-view-mode");
    writeDiffViewMode("columns");
    assert.equal(browser.store.get("pi-diff-view-mode"), undefined, "a mode that is not a mode is not written");
  } finally {
    browser.restore();
  }
});

test("a write tells every open diff, in the order that lets a reader see the new value", async () => {
  const browser = installBrowser();
  try {
    const { readDiffViewMode, writeDiffViewMode, subscribeDiffViewMode, diffViewModeListenerCount } = await load();
    const seen = [];
    const chat = () => seen.push(`chat:${readDiffViewMode()}`);
    const fileTab = () => seen.push(`file:${readDiffViewMode()}`);
    const gitView = () => seen.push(`git:${readDiffViewMode()}`);
    const offChat = subscribeDiffViewMode(chat);
    const offFile = subscribeDiffViewMode(fileTab);
    const offGit = subscribeDiffViewMode(gitView);
    assert.equal(diffViewModeListenerCount(), 3, "three surfaces are listening");

    writeDiffViewMode("unified");
    assert.deepEqual(seen, ["chat:unified", "file:unified", "git:unified"],
      "every diff that was already open repaints, and each reads the value it is about to paint");

    seen.length = 0;
    offChat();
    assert.equal(diffViewModeListenerCount(), 2, "an unmounted view stops listening");
    writeDiffViewMode("split");
    assert.deepEqual(seen, ["file:split", "git:split"], "the view that unmounted is not told, and not repainted");
    // Every subscription of this window goes away, so the store drops its storage
    // listener with the window this test installed. The next test installs a
    // different window object, and a listener left on the old one is invisible to it.
    offChat();
    offFile();
    offGit();
    assert.equal(diffViewModeListenerCount(), 0);
  } finally {
    browser.restore();
  }
});

test("a second window's write reaches this window's open diffs", async () => {
  const browser = installBrowser();
  try {
    const { readDiffViewMode, subscribeDiffViewMode } = await load();
    let notified = 0;
    const off = subscribeDiffViewMode(() => { notified += 1; });
    // Another tab wrote the key: localStorage changed, this window's memory did not.
    browser.store.set("pi-diff-view-mode", "unified");
    browser.emitStorage("pi-diff-view-mode");
    assert.equal(notified, 1, "the other window's change wakes this window's diffs");
    assert.equal(readDiffViewMode(), "unified");

    notified = 0;
    browser.emitStorage("pi-theme");
    assert.equal(notified, 0, "an unrelated key does not repaint every diff");
    off();
  } finally {
    browser.restore();
  }
});

test("a phone reads one column, and that clamp is the store's, not each renderer's", async () => {
  const { resolveDiffLayout } = await load();
  assert.equal(resolveDiffLayout("split"), "split");
  assert.equal(resolveDiffLayout("unified"), "unified");
  // Two columns of code do not fit 640px: the app's rule (upstream #1325).
  assert.equal(resolveDiffLayout("split", { narrow: true }), "unified");
  assert.equal(resolveDiffLayout("unified", { narrow: true }), "unified");
});
