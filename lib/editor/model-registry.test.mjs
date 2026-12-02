import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  MAX_INACTIVE_MODELS,
  MAX_PARKED_BYTES,
  PARKED_TEXT_CHAR_BYTES,
  acquireEditorModel,
  clearEditorModels,
  closeEditorDocument,
  closeEditorDocumentsNotIn,
  configureEditorModelLimits,
  editorDocumentTextSource,
  editorModelKeys,
  editorModelStats,
  estimateParkedTextBytes,
  monacoModelUris,
  releaseEditorModel,
  reportEditorDocumentText,
} = await jiti.import("./model-registry.ts");
const { clearEditorViewStates, editorViewStateKeys, saveEditorViewState } = await jiti.import("./view-state.ts");

/**
 * The editor's text models, owned by the document.
 *
 * The panel renders one viewer per editor group, so switching tabs unmounts the widget
 * that shows a document, and `editor.dispose()` leaves a model it did not create alone
 * (the standalone editor disposes only the one it made for itself). Without a policy,
 * every file the reader opened stayed a live `ITextModel` in Monaco's page-global
 * registry for the rest of the page's life, and every tab switch would have lost the
 * words if the model had gone with the widget.
 *
 * These checks run against a **fake** Monaco: the rules under test are the registry's
 * bookkeeping — who holds a reference, what a close owes, what the bound evicts, what
 * the words of a parked document cost — and each of those needs a model that answers
 * `getValue`, `getLanguageId`, `isDisposed` and `dispose`, and a registry that counts
 * models by uri. The real thing, with a real tokenization and a real undo stack, is
 * measured in `e2e/editor-model-lifecycle.mjs`.
 *
 * The fake is deliberately strict where the policy depends on it: a disposed model
 * answers nothing, a double dispose throws, and a uri may not have two live models.
 */

function createFakeMonaco() {
  const live = new Map();
  let created = 0;
  let disposed = 0;
  const monaco = {
    Uri: { parse: (value) => ({ toString: () => value }) },
    editor: {
      createModel(value, language, uri) {
        const key = uri.toString();
        if (live.has(key)) throw new Error(`a live model already answers ${key}`);
        created += 1;
        const model = {
          uri,
          text: value,
          language: language ?? "plaintext",
          disposed: false,
          isDisposed: () => model.disposed,
          getValue: () => {
            if (model.disposed) throw new Error(`a disposed model answers no text (${key})`);
            return model.text;
          },
          getLanguageId: () => {
            if (model.disposed) throw new Error(`a disposed model answers no language (${key})`);
            return model.language;
          },
          /** The reader typed: the model's buffer moved, and its undo stack with it. */
          type(next) {
            if (model.disposed) throw new Error(`a disposed model takes no edits (${key})`);
            model.text = next;
          },
          dispose() {
            if (model.disposed) throw new Error(`double dispose of ${key}`);
            model.disposed = true;
            live.delete(key);
            disposed += 1;
          },
        };
        live.set(key, model);
        return model;
      },
      getModel: (uri) => live.get(uri.toString()) ?? null,
      getModels: () => [...live.values()],
    },
    __counts: () => ({ created, disposed, live: live.size }),
  };
  return monaco;
}

const reset = () => {
  clearEditorModels();
  clearEditorViewStates();
  configureEditorModelLimits({ maxInactiveModels: MAX_INACTIVE_MODELS, maxParkedBytes: MAX_PARKED_BYTES });
};

/**
 * The six bookkeeping numbers a shape assertion is about.
 *
 * The stats object carries the byte accounting too, and a whole-object `deepEqual` there
 * would make every shape test rewrite its expected bytes. Picking the shape keys keeps the
 * assertion exact for what it names; the numbers a byte budget moves are asserted by name
 * in the checks that are about them.
 */
const shape = (monaco) => {
  const { documents, active, inactive, parked, closed, monacoModels } = editorModelStats(monaco);
  return { documents, active, inactive, parked, closed, monacoModels };
};

/** Tighten the bounds so a handful of documents is enough to exercise the policy. */
const limits = (maxInactiveModels, maxParkedBytes) =>
  configureEditorModelLimits(
    maxParkedBytes === undefined
      ? { maxInactiveModels }
      : { maxInactiveModels, maxParkedBytes },
  );

/** Tell the registry what the shell's tab record says about a document. */
const shell = (key, { dirty = false, shellHoldsText = false, diskBacked = true } = {}) =>
  reportEditorDocumentText(key, { dirty, shellHoldsText, diskBacked });

/** Show a document in an editor: the widget's `acquire`, and its release. */
const open = (monaco, key, text = `the words of ${key}`, language = "typescript") =>
  acquireEditorModel(monaco, key, { value: text, language });

test("a document takes one model, keyed by the document", () => {
  reset();
  const monaco = createFakeMonaco();
  const model = open(monaco, "file:/a.ts");
  assert.equal(monaco.editor.getModels().length, 1);
  assert.equal(monacoModelUris(monaco)[0], "inmemory://pi-desk.editor/file%3A%2Fa.ts");
  assert.equal(model.getValue(), "the words of file:/a.ts");
  assert.deepEqual(editorModelKeys(), ["file:/a.ts"]);
  assert.deepEqual(shape(monaco), {
    documents: 1, active: 1, inactive: 0, parked: 0, closed: 0, monacoModels: 1,
  });
});

test("the same document shown again is the same model, not a fresh copy", () => {
  reset();
  const monaco = createFakeMonaco();
  const first = open(monaco, "file:/a.ts");
  first.type("edited by the reader");
  releaseEditorModel("file:/a.ts");
  const second = open(monaco, "file:/a.ts");
  assert.equal(second, first, "the model object is reused, so its undo stack is the reader's");
  assert.equal(second.getValue(), "edited by the reader", "and the buffer is the reader's, not the parent's snapshot");
  assert.equal(monaco.__counts().created, 1, "one model per document, across a tab switch and back");
});

test("releasing leaves the document's words, its language and its history alone", () => {
  reset();
  const monaco = createFakeMonaco();
  const model = open(monaco, "file:/a.ts", "markdown words", "markdown");
  model.type("typed");
  releaseEditorModel("file:/a.ts");
  assert.equal(monaco.editor.getModels().length, 1, "the tab is open: nobody has thrown the document away");
  assert.equal(model.isDisposed(), false);
  assert.equal(model.getLanguageId(), "markdown", "the document's mode is kept with it");
  assert.deepEqual(shape(monaco), {
    documents: 1, active: 0, inactive: 1, parked: 0, closed: 0, monacoModels: 1,
  });
});

test("a closed document's model is disposed, and its stored place with it", () => {
  reset();
  const monaco = createFakeMonaco();
  const model = open(monaco, "file:/a.ts");
  saveEditorViewState("file:/a.ts", { viewState: { first: 40 } });
  releaseEditorModel("file:/a.ts");
  closeEditorDocument("file:/a.ts");
  assert.equal(model.isDisposed(), true, "the tab is gone for good: the document goes");
  assert.equal(monaco.editor.getModels().length, 0, "Monaco's registry no longer holds it");
  assert.deepEqual(editorModelKeys(), [], "and the registry forgets it, so the next open is a fresh document");
  assert.deepEqual(editorViewStateKeys(), [], "the closed document leaves no view-state row behind");
});

test("closing a document an editor is showing never disposes above the editor", () => {
  reset();
  const monaco = createFakeMonaco();
  const model = open(monaco, "file:/a.ts");
  model.type("unsaved words");
  closeEditorDocument("file:/a.ts");
  assert.equal(model.isDisposed(), false, "a live editor is on it: its buffer is not ours to take away");
  assert.equal(model.getValue(), "unsaved words");
  assert.deepEqual(editorModelStats(monaco).closed, 1, "the disposal is owed to the editor's release");
  // The widget's teardown, which is what React runs when the tab it rendered unmounts.
  releaseEditorModel("file:/a.ts");
  assert.equal(model.isDisposed(), true, "and the release settles it");
  assert.equal(monaco.editor.getModels().length, 0);
  assert.deepEqual(editorModelKeys(), []);
});

test("two editors on one document: one release never disposes", () => {
  reset();
  const monaco = createFakeMonaco();
  const first = open(monaco, "file:/a.ts");
  const second = open(monaco, "file:/a.ts");
  assert.equal(first, second, "one document, one model: a split panel shows the same buffer");
  releaseEditorModel("file:/a.ts");
  assert.equal(second.isDisposed(), false, "an editor is still showing it");
  assert.equal(second.getValue(), "the words of file:/a.ts");
  assert.deepEqual(shape(monaco), {
    documents: 1, active: 1, inactive: 0, parked: 0, closed: 0, monacoModels: 1,
  });
  releaseEditorModel("file:/a.ts");
  assert.equal(second.isDisposed(), false, "the tab is open, so the document stays for the next viewer");
});

test("a reference is released once per acquire, and never below zero", () => {
  reset();
  const monaco = createFakeMonaco();
  open(monaco, "file:/a.ts");
  releaseEditorModel("file:/a.ts");
  releaseEditorModel("file:/a.ts");
  releaseEditorModel("file:/nope.ts");
  assert.equal(monaco.editor.getModels().length, 1, "an extra release does not park a document out of turn");
  assert.deepEqual(editorModelStats(monaco).active, 0);
});

test("the inactive models are bounded, and the words of a parked document survive", () => {
  reset();
  const monaco = createFakeMonaco();
  const total = MAX_INACTIVE_MODELS + 6;
  for (let i = 0; i < total; i += 1) {
    const model = open(monaco, `file:/f${i}.ts`, `body ${i}`, "typescript");
    model.type(`typed body ${i}`);
    releaseEditorModel(`file:/f${i}.ts`);
  }
  const stats = editorModelStats(monaco);
  assert.equal(stats.inactive, MAX_INACTIVE_MODELS, "open documents with a live model: the bound, not the day's work");
  assert.equal(stats.parked, 6, "the six least recently shown gave their models back");
  assert.equal(monaco.editor.getModels().length, MAX_INACTIVE_MODELS);
  assert.equal(stats.documents, total, "every document of the session is still known");

  // The park is a model, not a document: the words come back, in the document's mode.
  const reopened = open(monaco, "file:/f0.ts", "the stale snapshot the parent happens to hold", "plaintext");
  assert.equal(reopened.getValue(), "typed body 0", "a parked tab reopens with the buffer the reader left");
  assert.equal(reopened.getLanguageId(), "typescript", "and in the mode the document had, not the one asked for");
  assert.equal(
    monaco.editor.getModels().length,
    MAX_INACTIVE_MODELS + 1,
    "the returning document pays one live model for the editor that is now on it; the bound is the models nobody is showing",
  );
  assert.deepEqual(shape(monaco), {
    documents: total, active: 1, inactive: MAX_INACTIVE_MODELS, parked: 5, closed: 0, monacoModels: MAX_INACTIVE_MODELS + 1,
  }, "the ceiling is the bound plus the editors on screen, and it never drifts up");
});

test("the park is the least recently shown document, not the first opened", () => {
  reset();
  const monaco = createFakeMonaco();
  const seen = [];
  for (let i = 0; i < MAX_INACTIVE_MODELS; i += 1) {
    const key = `file:/f${i}.ts`;
    open(monaco, key, `body ${i}`);
    releaseEditorModel(key);
    seen.push(key);
  }
  assert.equal(editorModelStats(monaco).parked, 0, "exactly at the bound, nothing has been given back");
  // The reader goes back to the first document, then opens one more.
  open(monaco, seen[0], "body 0");
  releaseEditorModel(seen[0]);
  open(monaco, "file:/extra.ts", "extra");
  releaseEditorModel("file:/extra.ts");
  assert.equal(editorModelStats(monaco).parked, 1);
  const parkedKey = editorModelKeys().find((key) => {
    const model = monaco.editor.getModel({ toString: () => `inmemory://pi-desk.editor/${encodeURIComponent(key)}` });
    return model === null;
  });
  assert.equal(parkedKey, seen[1], "the document shown again is not the one evicted; the one nobody looked at is");
});

test("a document an editor is showing is never parked, however many arrive after it", () => {
  reset();
  const monaco = createFakeMonaco();
  const pinned = open(monaco, "file:/pinned.ts", "the reader is on this row");
  for (let i = 0; i < MAX_INACTIVE_MODELS + 8; i += 1) {
    const key = `file:/f${i}.ts`;
    open(monaco, key, `body ${i}`);
    releaseEditorModel(key);
  }
  assert.equal(pinned.isDisposed(), false, "a live editor is the one rule the bound never crosses");
  assert.equal(pinned.getValue(), "the reader is on this row");
  assert.equal(editorModelStats(monaco).active, 1);
  assert.equal(editorModelStats(monaco).inactive, MAX_INACTIVE_MODELS);
});

test("a document closed for good is not parked and never comes back", () => {
  reset();
  const monaco = createFakeMonaco();
  for (let i = 0; i < 3; i += 1) {
    const key = `file:/f${i}.ts`;
    open(monaco, key, `body ${i}`);
    releaseEditorModel(key);
    closeEditorDocument(key);
  }
  assert.deepEqual(editorModelKeys(), [], "closed documents leave the registry, so the bound is for open work");
  assert.equal(monaco.editor.getModels().length, 0);
});

test("the tab list is the rule: every document without a tab is closed", () => {
  reset();
  const monaco = createFakeMonaco();
  const models = [];
  for (const key of ["file:/a.ts", "file:/b.ts", "file:/c.ts"]) {
    models.push([key, open(monaco, key)]);
    releaseEditorModel(key);
  }
  saveEditorViewState("file:/b.ts", { viewState: { first: 3 } });
  // The reader closed b and c, in some way the shell has not been taught about.
  closeEditorDocumentsNotIn(new Set(["file:/a.ts"]));
  assert.deepEqual(editorModelKeys(), ["file:/a.ts"]);
  assert.equal(models[0][1].isDisposed(), false);
  assert.equal(models[1][1].isDisposed(), true, "b is gone");
  assert.equal(models[2][1].isDisposed(), true, "and so is c");
  assert.deepEqual(editorViewStateKeys(), [], "their stored places go with them");
  assert.equal(monaco.editor.getModels().length, 1);
});

test("the tab-list rule closes a document whose editor is still mounted, and the teardown finishes it", () => {
  reset();
  const monaco = createFakeMonaco();
  const model = open(monaco, "file:/a.ts", "unsaved buffer");
  closeEditorDocumentsNotIn(new Set());
  assert.equal(model.isDisposed(), false, "the editor is on it");
  assert.deepEqual(editorModelKeys(), ["file:/a.ts"], "the entry stays until the reference is gone");
  releaseEditorModel("file:/a.ts");
  assert.equal(model.isDisposed(), true);
  assert.deepEqual(editorModelKeys(), []);
});

test("a model disposed behind the registry's back is rebuilt, not handed out", () => {
  reset();
  const monaco = createFakeMonaco();
  const model = open(monaco, "file:/a.ts", "words");
  // A dev reload re-instantiates Monaco's services and takes the model with it.
  releaseEditorModel("file:/a.ts");
  model.dispose();
  const rebuilt = open(monaco, "file:/a.ts", "words from disk", "markdown");
  assert.notEqual(rebuilt, model, "the dead model is not handed to the new editor");
  assert.equal(rebuilt.isDisposed(), false);
  assert.equal(rebuilt.getValue(), "words from disk");
  assert.equal(monaco.editor.getModels().length, 1, "and the stale entry is not kept beside it");
});

test("clear gives every model back exactly once", () => {
  reset();
  const monaco = createFakeMonaco();
  for (let i = 0; i < 5; i += 1) open(monaco, `file:/f${i}.ts`);
  clearEditorModels();
  assert.deepEqual(editorModelKeys(), []);
  assert.equal(monaco.editor.getModels().length, 0);
  assert.equal(monaco.__counts().disposed, 5, "five created, five disposed, no double dispose");
});

// ---------------------------------------------------------------------------
// The parking lot's words: bytes, duplicates, and what the budget may not touch.
//
// `MAX_INACTIVE_MODELS` bounds Monaco documents. It says nothing about the text kept for
// the documents whose models were given back, and that is the half of the cost a long day
// accumulates: twenty-four parked copies of a 2 MB generated file is 48 MB the page shows
// nowhere. These checks are the other half: the words are counted, a document whose latest
// text already lives somewhere else is parked **without** a copy, and a budget is never met
// by destroying the only copy of unsaved words.
// ---------------------------------------------------------------------------

test("the stats report the byte accounting beside the model counts", () => {
  reset();
  const monaco = createFakeMonaco();
  assert.deepEqual(
    { ...editorModelStats(monaco) }.parkedBytes, 0,
    "an empty page holds no parked text",
  );
  const stats = editorModelStats(monaco);
  assert.equal(stats.maxParkedBytes, MAX_PARKED_BYTES, "the budget a probe can read is the budget in force");
  assert.equal(stats.maxInactiveModels, MAX_INACTIVE_MODELS);
  assert.equal(stats.releasedParked, 0);
  assert.equal(stats.duplicateParks, 0);
  assert.equal(stats.parkedWithText, 0);
  assert.equal(stats.parkedProtectedBytes, 0);
  assert.equal(estimateParkedTextBytes("abcd"), 4 * PARKED_TEXT_CHAR_BYTES, "the estimate is UTF-16 characters");
  assert.equal(estimateParkedTextBytes(null), 0);
});

test("a parked document's words are counted against the budget", () => {
  reset();
  limits(0);
  const monaco = createFakeMonaco();
  const body = "x".repeat(100);
  for (const key of ["file:/a.ts", "file:/b.ts", "file:/c.ts"]) {
    open(monaco, key, body);
    releaseEditorModel(key);
  }
  const stats = editorModelStats(monaco);
  assert.equal(stats.parked, 3, "three documents gave their models back");
  assert.equal(stats.parkedWithText, 3, "and none of them was reported, so all three keep their words");
  assert.equal(stats.parkedBytes, 3 * estimateParkedTextBytes(body));
  assert.equal(stats.parkedProtectedBytes, stats.parkedBytes, "unreported words are originals: the budget may not spend them");
});

test("a clean file the disk knows is parked with no copy at all", () => {
  reset();
  limits(0);
  const monaco = createFakeMonaco();
  const key = "file:/big.ts";
  const body = "read-only file body";
  shell(key, { dirty: false, shellHoldsText: false, diskBacked: true });
  open(monaco, key, body);
  releaseEditorModel(key);

  const stats = editorModelStats(monaco);
  assert.equal(stats.parked, 1, "the document is parked");
  assert.equal(stats.parkedWithText, 0, "its words are not: the disk holds them, and a second copy buys the reader nothing");
  assert.equal(stats.parkedBytes, 0);
  assert.equal(stats.duplicateParks, 1, "and the check that it happened is a number, not a comment");

  // The reopen reads the file again, and that read is the newest copy — a file that moved
  // on disk while parked comes back as the file, not as the photograph the tab once took.
  const reopened = open(monaco, key, "the disk's newer bytes", "typescript");
  assert.equal(reopened.getValue(), "the disk's newer bytes", "the fresh read wins over the stale snapshot");
  assert.equal(reopened.getLanguageId(), "typescript", "in the language of the parked document");
});

test("a dirty document the tab record holds is parked with no copy, and reopens on the newest text", () => {
  reset();
  limits(0);
  const monaco = createFakeMonaco();
  const key = "file:/draft.ts";
  const model = open(monaco, key, "on disk");
  model.type("typed v1");
  // The reader typed on: the model is gone, and the tab's `draft` is the newest copy.
  shell(key, { dirty: true, shellHoldsText: true, diskBacked: true });
  releaseEditorModel(key);
  assert.equal(editorModelStats(monaco).parkedBytes, 0, "the tab record carries the buffer, so the parking lot does not");

  const reopened = open(monaco, key, "typed v2");
  assert.equal(reopened.getValue(), "typed v2", "the shell's latest buffer is what comes back, not an older snapshot");
});

test("an unreported document keeps its unsaved words across parking and restoration", () => {
  reset();
  limits(0);
  const monaco = createFakeMonaco();
  const key = "file:/unknown.ts";
  const model = open(monaco, key, "the disk's copy");
  model.type("unsaved words the shell never reported");
  releaseEditorModel(key);
  assert.equal(editorModelStats(monaco).parkedBytes, estimateParkedTextBytes("unsaved words the shell never reported"));
  const reopened = open(monaco, key, "the disk's copy");
  assert.equal(reopened.getValue(), "unsaved words the shell never reported", "the parked copy is the document, so it is kept");
});

test("the byte budget is never met by destroying the only copy of unsaved words", () => {
  reset();
  const monaco = createFakeMonaco();
  limits(0, 400);
  const body = "x".repeat(100);
  for (let i = 0; i < 5; i += 1) {
    const key = `file:/f${i}.ts`;
    const model = open(monaco, key, body);
    model.type(`${i}: ${body}`);
    releaseEditorModel(key);
  }
  const stats = editorModelStats(monaco);
  assert.ok(stats.parkedBytes > 400, "the budget is over, and the registry says so instead of emptying documents");
  assert.equal(stats.parkedProtectedBytes, stats.parkedBytes, "every word left is the only copy of that document");
  assert.equal(stats.parked, 5, "no document was dropped to meet a budget it cannot pay");
  for (let i = 0; i < 5; i += 1) {
    const key = `file:/f${i}.ts`;
    assert.equal(open(monaco, key, "stale").getValue(), `${i}: ${body}`, `document ${i} kept its unsaved words`);
    releaseEditorModel(key);
  }
});

test("a clean report frees the parked words at once, and the budget is met again", () => {
  reset();
  const monaco = createFakeMonaco();
  limits(0, 400);
  const body = "x".repeat(100);
  const keys = [];
  for (let i = 0; i < 5; i += 1) {
    const key = `file:/f${i}.ts`;
    keys.push(key);
    open(monaco, key, body);
    releaseEditorModel(key);
  }
  assert.equal(editorModelStats(monaco).parkedBytes, 5 * estimateParkedTextBytes(body), "nothing reported: all five are originals");
  // The reader saved them: the disk now holds what the parking lot was carrying.
  for (const key of keys) shell(key, { dirty: false, shellHoldsText: false, diskBacked: true });
  const stats = editorModelStats(monaco);
  assert.equal(stats.parkedBytes, 0, "a save is what makes a parked document free");
  assert.equal(stats.parkedProtectedBytes, 0);
  assert.equal(stats.releasedParked, 5, "and the releases are counted, not assumed");
  assert.equal(stats.parked, 5, "the documents themselves are still open tabs");
  assert.equal(monaco.editor.getModels().length, 0, "no parked document holds a model");
});

test("lowering the budget releases only duplicates and reports the bytes it cannot take", () => {
  reset();
  limits(0);
  const monaco = createFakeMonaco();
  const body = "x".repeat(100);
  const keys = [];
  for (let i = 0; i < 6; i += 1) {
    const key = `file:/f${i}.ts`;
    keys.push(key);
    open(monaco, key, body);
    releaseEditorModel(key);
  }
  const kept = keys.slice(4);
  for (const key of keys.slice(0, 4)) shell(key, { dirty: false, shellHoldsText: false, diskBacked: true });
  assert.equal(editorModelStats(monaco).parkedBytes, kept.length * estimateParkedTextBytes(body));
  configureEditorModelLimits({ maxParkedBytes: estimateParkedTextBytes(body) });
  const stats = editorModelStats(monaco);
  assert.equal(stats.parkedBytes, kept.length * estimateParkedTextBytes(body), "the two unreported documents are originals");
  assert.equal(stats.parkedProtectedBytes, stats.parkedBytes, "reported in the report, not swallowed by the budget");
  for (const key of kept) {
    assert.equal(open(monaco, key, "stale").getValue(), body, `${key} keeps its words`);
    releaseEditorModel(key);
  }
});

test("closing a parked document gives its bytes back exactly, and never below zero", () => {
  reset();
  limits(0);
  const monaco = createFakeMonaco();
  const body = "y".repeat(80);
  for (const key of ["file:/a.ts", "file:/b.ts", "file:/c.ts"]) {
    open(monaco, key, body);
    releaseEditorModel(key);
  }
  assert.equal(editorModelStats(monaco).parkedBytes, 3 * estimateParkedTextBytes(body));
  closeEditorDocument("file:/b.ts");
  assert.equal(editorModelStats(monaco).parkedBytes, 2 * estimateParkedTextBytes(body));
  closeEditorDocumentsNotIn(new Set());
  assert.equal(editorModelStats(monaco).parkedBytes, 0, "closed documents leave no words behind");
  clearEditorModels();
  assert.equal(editorModelStats(monaco).parkedBytes, 0, "and a reset cannot go negative");
});

test("a document closed while its editor is active costs no parked text", () => {
  reset();
  const monaco = createFakeMonaco();
  const model = open(monaco, "file:/a.ts", "typed words");
  closeEditorDocument("file:/a.ts");
  assert.equal(editorModelStats(monaco).parkedBytes, 0, "the tab is closed: its buffer is owed to the editor's teardown");
  releaseEditorModel("file:/a.ts");
  assert.equal(model.isDisposed(), true);
  assert.equal(editorModelStats(monaco).parkedBytes, 0);
  assert.deepEqual(editorModelKeys(), []);
});

test("repeated parking and restoration does not drift the accounting", () => {
  reset();
  // A bound of two, so a five-tab loop is a marathon: every round parks three documents,
  // and the claim is that the byte accounting survives twenty rounds of it.
  limits(2);
  const monaco = createFakeMonaco();
  const keys = ["file:/a.ts", "file:/b.ts", "file:/c.ts", "file:/d.ts", "file:/e.ts"];
  const body = "z".repeat(64);
  for (const key of keys) shell(key, { dirty: true, shellHoldsText: true, diskBacked: true });
  for (let round = 0; round < 20; round += 1) {
    for (const key of keys) {
      const model = open(monaco, key, `round ${round}`);
      model.type(`typed ${round}`);
      releaseEditorModel(key);
    }
  }
  const stats = editorModelStats(monaco);
  assert.equal(stats.inactive, 2, "the live-model bound is exactly what it says");
  assert.equal(stats.parked, 3, "three documents gave their models back on the last round");
  assert.equal(stats.parkedBytes, 0, "the shell holds every buffer, so the parking lot holds no text at all");
  assert.ok(stats.duplicateParks > 0, "every park of this loop is a duplicate, and the count shows it");
  assert.ok(stats.duplicateParks <= keys.length * 20, "and the count does not run away from the parks that happened");
  assert.equal(monaco.editor.getModels().length, 2, "the bound is Monaco's model count, not a leak");
  for (const key of keys) {
    // The newest words are the tab's, and a reopened document takes them: the parked copy
    // was never kept, so a stale one cannot win.
    assert.equal(open(monaco, key, "typed 19").getValue(), "typed 19", `${key} reopens on the newest text`);
  }
  closeEditorDocumentsNotIn(new Set());
  assert.equal(editorModelStats(monaco).parkedBytes, 0);
});

test("a day of reading files costs no parked text, and the model bound holds", () => {
  reset();
  const monaco = createFakeMonaco();
  const big = "f".repeat(50 * 1024);
  for (let i = 0; i < 40; i += 1) {
    const key = `file:/f${i}.ts`;
    shell(key, { dirty: false, shellHoldsText: false, diskBacked: true });
    open(monaco, key, big);
    releaseEditorModel(key);
  }
  const stats = editorModelStats(monaco);
  assert.equal(stats.inactive, MAX_INACTIVE_MODELS, "the live-model bound catches the marathon");
  assert.equal(stats.parked, 40 - MAX_INACTIVE_MODELS);
  assert.ok(stats.parkedBytes <= MAX_PARKED_BYTES, `parked text stays inside the budget (${stats.parkedBytes})`);
  assert.equal(stats.parkedBytes, 0, "every parked document is a clean file the disk answers for");
  assert.equal(stats.duplicateParks, 40 - MAX_INACTIVE_MODELS);
});

test("a shell report for a document that does not exist yet is kept, and adopted when it opens", () => {
  reset();
  const monaco = createFakeMonaco();
  const key = "file:/tab.ts";
  shell(key, { dirty: false, shellHoldsText: false, diskBacked: true });
  assert.deepEqual(editorModelKeys(), [], "a report does not open a document");
  assert.equal(editorModelStats(monaco).documents, 0);
  assert.deepEqual(editorDocumentTextSource(key), { dirty: false, shellHoldsText: false, diskBacked: true }, "but the answer is kept");
  assert.equal(editorModelStats(monaco).reportedSources, 1);

  open(monaco, key, "the file's words");
  releaseEditorModel(key);
  assert.equal(
    editorModelStats(monaco).parkedBytes, 0,
    "the first park of an ordinary file adopts the standing report, and costs no text",
  );

  closeEditorDocument(key);
  assert.equal(editorDocumentTextSource(key), null, "a closed tab's report goes with the tab");
});

test("the source a document was reported with is what the registry believes", () => {
  reset();
  const monaco = createFakeMonaco();
  const key = "file:/a.ts";
  open(monaco, key, "words");
  assert.equal(editorDocumentTextSource(key), null, "never reported");
  shell(key, { dirty: true, shellHoldsText: true, diskBacked: true });
  assert.deepEqual(editorDocumentTextSource(key), { dirty: true, shellHoldsText: true, diskBacked: true });
  releaseEditorModel(key);
  assert.equal(editorModelStats(monaco).parkedBytes, 0, "and the park acted on it");
});
