import assert from "node:assert/strict";
import test from "node:test";

const { documentValueNeedsApply, documentValueSyncOf } = await import("./document-sync.ts");

/**
 * Who may write the document, in the only place that decides.
 *
 * The shape the tests walk is the reader's: type, the editor reports, React renders
 * that report back, a save's settle and a read's answer land in between. The old
 * code answered every prop that was not the text of the last report by replacing the
 * whole document, and a rapid typist paid for it: characters vanished, the caret was
 * restored at a column the older text did not have, and the next keystroke landed
 * inside the word — `test` became `tset`, or `tst`.
 *
 * The browser harness (`e2e/editor-typing-sync.mjs`) measures the same rule through
 * real Monaco, real typing and a real save; these tests pin the decision itself.
 */

const SOURCE = "file:/repo/a.ts|1|v2|1700000000000";

test("the model's own text is not a write", () => {
  assert.equal(documentValueSyncOf({
    value: "test", current: "test", reported: "test", contentSource: SOURCE, appliedSource: SOURCE,
  }), "none");
});

test("the editor's own report, coming back one beat later, is never written", () => {
  const sync = documentValueSyncOf({
    value: "tes", current: "test", reported: "tes", contentSource: SOURCE, appliedSource: SOURCE,
  });
  assert.equal(sync, "echo");
  assert.equal(documentValueNeedsApply(sync), false);
});

test("an older snapshot of the document the editor already applied is refused", () => {
  // The save's settle that clears the draft before it states the disk's bytes: the
  // model carries `test-more`, the parent renders `test`, and the source is the one
  // the editor applied when the file was read.
  const sync = documentValueSyncOf({
    value: "test", current: "test-more", reported: "test-more", contentSource: SOURCE, appliedSource: SOURCE,
  });
  assert.equal(sync, "stale");
  assert.equal(documentValueNeedsApply(sync), false);
});

test("a read's answer is the document moving, and it is applied", () => {
  // A reload, a watcher's change, a tab's document: each one is a read, so the source
  // the parent names is new.
  const sync = documentValueSyncOf({
    value: "on disk", current: "test", reported: "test",
    contentSource: "file:/repo/a.ts|2|v3|1700000001000", appliedSource: SOURCE,
  });
  assert.equal(sync, "external");
  assert.equal(documentValueNeedsApply(sync), true);
});

test("the first bytes of a document are applied, with no source applied yet", () => {
  const sync = documentValueSyncOf({
    value: "opened", current: "", reported: null, contentSource: SOURCE, appliedSource: null,
  });
  assert.equal(sync, "external");
  assert.equal(documentValueNeedsApply(sync), true);
});

test("a parent that names no bytes keeps the contract it has always had", () => {
  const sync = documentValueSyncOf({
    value: "older", current: "newer", reported: "newer", contentSource: undefined, appliedSource: null,
  });
  assert.equal(sync, "external");
});

test("a render the model already matches leaves the parent's bytes marked as applied", () => {
  // The read of a file whose bytes the model already carries: nothing is written, and
  // the source becomes the known one. The save's settle that follows carries the same
  // source and the disk's older text — the shape that used to rewind the document.
  const document = { model: "test", reported: "test", applied: null, source: SOURCE };
  const render = (value) => documentValueSyncOf({
    value,
    current: document.model,
    reported: document.reported,
    contentSource: document.source,
    appliedSource: document.applied,
  });
  assert.equal(render("test"), "none");
  document.applied = document.source;
  assert.equal(render("tes"), "stale", "the same source, older bytes: the model stands");
  assert.equal(document.model, "test");
});

test("rapid typing keeps every character, and a late snapshot cannot move one", () => {
  const document = { model: "", reported: null, applied: SOURCE, source: SOURCE };
  const render = (value) => documentValueSyncOf({
    value,
    current: document.model,
    reported: document.reported,
    contentSource: document.source,
    appliedSource: document.applied,
  });

  for (const character of "test") {
    document.model += character;
    document.reported = document.model;
    // React renders the report back, and the render must not write the document.
    assert.equal(documentValueNeedsApply(render(document.model)), false, `the report ${document.model} is the model's own text`);
  }

  // A render from the disk's older bytes, with no read behind it.
  assert.equal(render("tes"), "stale");
  assert.equal(document.model, "test", "the document the reader typed is standing");

  // The next keystroke lands where the reader left the caret, not one column early.
  document.model = `${document.model.slice(0, document.model.length)}e`;
  assert.equal(document.model, "teste");

  // A read of the file lands: that is the document, and it is applied.
  document.source = "file:/repo/a.ts|2|v3|1700000002000";
  const reload = render("reloaded");
  assert.equal(reload, "external");
  document.model = "reloaded";
  document.reported = "reloaded";
  document.applied = document.source;
  assert.equal(render("reloaded"), "none");
});
