import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * What a Save is allowed to promise, per document.
 *
 * The panel's strip mixes documents that save in different ways, and the save key
 * reads the tab. A tab that says only `kind: "untitled"` cannot tell a scratch
 * buffer from a file the browser picked, and the difference is the sentence the
 * header shows and the dialog a Save opens. These are the rules the shell asks,
 * stated as documents — a name is never one of the inputs.
 */
const jiti = createJiti(import.meta.url);
const {
  hasWritableTarget,
  isPathlessDocument,
  needsSaveTarget,
  persistenceForTab,
  persistencePathNoteKey,
  writesThroughShell,
} = await jiti.import("./document-persistence.ts");

// ── the shape a tab is written down as ───────────────────────────────────────

test("a tab declares its shape when it has one", () => {
  assert.equal(persistenceForTab({ filePath: "/repo/a.md", persistence: "workspace-file" }), "workspace-file");
  // A browser-picked file that was given a path by nothing: the declaration wins,
  // and the label ("notes.txt") is not evidence of anything.
  assert.equal(persistenceForTab({ filePath: "", persistence: "browser-file-handle", browserPicked: true }), "browser-file-handle");
});

test("an older tab answers from what the shell used to keep", () => {
  assert.equal(persistenceForTab({ filePath: "/repo/a.md" }), "workspace-file");
  assert.equal(persistenceForTab({ filePath: "", browserPicked: true }), "browser-file-readonly", "bytes and a name, no way home");
  assert.equal(persistenceForTab({ filePath: "" }), "scratch", "a buffer the app made");
});

// ── the save key ─────────────────────────────────────────────────────────────

test("Save asks for a place for a document that has none", () => {
  assert.equal(needsSaveTarget("scratch", ""), true, "the new file: Cmd+S is Save As");
  assert.equal(needsSaveTarget("browser-file-readonly", ""), true, "a picked file a browser cannot write back");
  assert.equal(needsSaveTarget("browser-file-handle", ""), true, "the first save picks the file the handle writes");
  assert.equal(needsSaveTarget("workspace-file", "/repo/a.md"), false, "a file writes its own path");
  assert.equal(needsSaveTarget("native-file", "/tmp/notes.md"), false, "a native path writes itself");
});

test("Save writes where the document lives, and never promises a write it cannot do", () => {
  // "Has a target" is the document's own place: a path, or the handle the browser
  // handed for this tab. A picked file in Safari or Firefox has a name and bytes and
  // no way home, and a Save that claimed to write it would be a lie with a check mark.
  assert.equal(writesThroughShell("workspace-file", true), true);
  assert.equal(writesThroughShell("native-file", true), true);
  assert.equal(writesThroughShell("browser-file-handle", true), true, "the handle is the write");
  assert.equal(writesThroughShell("browser-file-readonly", true), false, "bytes, no handle, no write");
  assert.equal(writesThroughShell("scratch", true), false, "a scratch buffer has no place until Save As picks one");
  for (const kind of ["workspace-file", "native-file", "browser-file-handle", "browser-file-readonly", "scratch"]) {
    assert.equal(writesThroughShell(kind, false), false, `${kind} with no target writes nothing`);
  }
});

test("a document the disk does not know is routed to Save As", () => {
  assert.equal(isPathlessDocument("scratch", ""), true);
  assert.equal(isPathlessDocument("browser-file-readonly", ""), true, "the browser reported a name, never a path");
  assert.equal(isPathlessDocument("browser-file-handle", ""), false, "the handle is where the document lives");
  assert.equal(isPathlessDocument("workspace-file", "/repo/a.md"), false);
  assert.equal(isPathlessDocument("scratch", "/repo/a.md"), false, "a path ends the scratch life, whatever the record says");
});

test("a writable target is not the same question as a place to write", () => {
  assert.equal(hasWritableTarget("scratch"), false);
  for (const kind of ["workspace-file", "native-file", "browser-file-handle", "browser-file-readonly"]) {
    assert.equal(hasWritableTarget(kind), true, `${kind} is a document a Save can act on`);
  }
});

// ── the header's sentence ────────────────────────────────────────────────────

test("the header shows the path, or says what the document is", () => {
  assert.equal(persistencePathNoteKey("workspace-file", "/repo/a.md"), null, "a file shows its folders");
  assert.equal(persistencePathNoteKey("native-file", "/tmp/notes.md"), null);
  assert.equal(
    persistencePathNoteKey("browser-file-readonly", ""),
    "files.noPathBrowserPicked",
    "a picked file says where it came from, before Save is pressed",
  );
  assert.equal(persistencePathNoteKey("browser-file-handle", ""), "files.noPathBrowserPicked");
  assert.equal(persistencePathNoteKey("scratch", ""), "files.noPathUntitled", "a buffer says it is not saved yet");
});

test("the keys the header asks for exist in English", async () => {
  // The header translates a key it is handed. A key that is not in the pack is a
  // header that prints its own key — the sentence the reader needs becomes a string
  // of dots, in the one place the app is supposed to be plain about a Save.
  const { englishMessages } = await jiti.import("../i18n/locale-plugins.ts");
  for (const key of ["files.noPathUntitled", "files.noPathBrowserPicked"]) {
    assert.ok(typeof englishMessages[key] === "string" && englishMessages[key].length > 0, `${key} has words`);
  }
});
