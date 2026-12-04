import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

// An editor that does not start paints an empty box.
//
// Monaco instantiates every editor contribution inside `editor.create()`, so a
// contribution whose service is missing from the page's module graph throws out of
// the create call — `[createInstance] CodeLensContribution depends on UNKNOWN
// service ICodeLensCache.` Before the classifier, the app caught only the module
// **import**: the construction ran outside any handler, so the rejection vanished
// into the browser, the panel showed a blank editor, and the reader had one signal
// — the box that stopped showing their file.
//
// What the panel owes them is the sentence and the gesture: a page whose modules
// no longer match the dev server's is repaired by a reload, and nothing else.

const source = (await readFile(new URL("./CodeEditor.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const stylesheet = (await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const jiti = createJiti(import.meta.url);
const locales = {
  en: (await jiti.import("../lib/i18n/messages/en.ts")).enLocale.messages,
  "zh-CN": (await jiti.import("../lib/i18n/messages/zh-CN.ts")).zhCNLocale.messages,
  "zh-TW": (await jiti.import("../lib/i18n/messages/zh-TW.ts")).zhTWLocale.messages,
};

test("both halves of the editor's start are handled", () => {
  // Modules, then construction. One handler is the bug this pins: the modules
  // arriving is not the same claim as the widget being built. Both halves ask the
  // one reporter, because the answer differs by the *reason*, not by the half.
  const sites = source.match(/reportStartFailure\(error\)/g) ?? [];
  assert.equal(sites.length, 2, "the module load and the construction each report their failure");
  assert.match(
    source,
    /setReady\(true\);\s*setFailed\(null\);\s*\}\)\(\)\.catch\(\(error\) => \{[\s\S]*?reportStartFailure\(error\);/,
    "the editor construction's rejection reaches the failure state",
  );
  assert.match(source, /const failure = classifyEditorStartFailure\(error\);/, "the reporter classifies once, for both halves");
});

test("a stale page reloads itself, through the budget and not a bare location.reload", () => {
  // The reader is looking at an empty box; a page refresh is not a decision worth
  // asking for. The reload goes through the budgeted rule, so it cannot loop, and
  // the row keeps its own Reload for the page that has spent the budget.
  assert.match(source, /if \(failure\.reason === "stale-modules"\) \{[\s\S]*?reloadForStaleEditorModules\(\{/);
  assert.match(source, /read: \(\) => getPrefJson<unknown>\(APP_PREF_KEYS\.editorStaleReload\)/);
  assert.match(source, /write: \(record\) => setPrefJson\(APP_PREF_KEYS\.editorStaleReload, record\)/);
  assert.match(source, /reload: \(\) => window\.location\.reload\(\)/);
  assert.match(
    source,
    /const failure = classifyEditorStartFailure\(error\);[\s\S]{0,400}?setFailed\(failure\);\s*if \(failure\.reason === "stale-modules"\)/,
    "the news is painted before the repair is attempted: a reload the browser refuses leaves the row, not an empty box",
  );
});

test("a failed Monaco load is not sticky for the rest of the page", () => {
  // `monacoPromise` is the shared promise every later editor awaits. A rejection
  // left in it makes the first failed start the last one: every file the reader
  // opens afterwards reports the same dead modules, tokenizer included.
  assert.match(
    source,
    /request\.catch\(\(\) => \{\s*if \(monacoPromise === request\) monacoPromise = null;\s*\}\);\s*monacoPromise = request;/,
    "a rejected load clears the shared promise, as a rejected language registration does",
  );
});

test("a failure a reload cannot repair offers the retry the load now allows", () => {
  assert.match(source, /\[startNonce\]\);/, "the start re-runs when the nonce moves");
  assert.match(source, /setStartNonce\(\(nonce\) => nonce \+ 1\)/);
  assert.match(source, /t\("editor\.startFailed\.retry"\)/);
});

test("the failure state carries a reason, not a bare string", () => {
  assert.match(source, /useState<EditorStartFailure \| null>\(null\)/);
  assert.equal(
    /setFailed\(\s*"/.test(source),
    false,
    "no failure is written as a literal sentence: the classifier and the messages say it",
  );
});

test("the row says what happened and offers the reload", () => {
  const row = source.slice(source.indexOf('className="file-viewer-message code-editor-failed"'));
  const block = row.slice(0, row.indexOf("<span className=\"sr-only\">"));
  assert.match(block, /role="alert"/, "a screen reader is told the editor did not start");
  assert.match(block, /t\("editor\.startFailed", \{/);
  assert.match(block, /t\("editor\.startFailed\.staleModules"\)/);
  assert.match(block, /t\("editor\.startFailed\.unknown"\)/);
  assert.match(block, /failed\.reason === "stale-modules"/, "only the reloadable case offers a reload");
  assert.match(block, /window\.location\.reload\(\)/);
  assert.match(block, /t\("editor\.startFailed\.reload"\)/);
});

test("the messages exist in every locale, with the placeholder the call passes", () => {
  for (const [name, messages] of Object.entries(locales)) {
    for (const key of [
      "editor.startFailed",
      "editor.startFailed.unknown",
      "editor.startFailed.staleModules",
      "editor.startFailed.reload",
      "editor.startFailed.retry",
    ]) {
      assert.equal(typeof messages[key], "string", `${name} carries ${key}`);
      assert.ok(messages[key].trim().length > 0, `${name} keeps ${key} non-empty`);
    }
    assert.match(messages["editor.startFailed"], /\{message\}/, `${name} keeps the message slot`);
  }
});

test("the row is styled in the sheet, not in the component", () => {
  assert.match(stylesheet, /\.code-editor-failed \{/);
  assert.match(stylesheet, /\.code-editor-failed \{[\s\S]*?background: var\(--bg-panel\);/);
  assert.equal(
    /className="code-editor-failed"[^>]*style=/.test(source),
    false,
    "the row carries no inline style",
  );
});
