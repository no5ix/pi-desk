import assert from "node:assert/strict";
import test from "node:test";

const { documentValueNeedsApply, documentValueSyncOf, readOutcomeOf } = await import("./document-sync.ts");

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

/**
 * The read's answer, decided before it touches a component.
 *
 * A read is asked for by the editor's own life — the open, a Reload, a watcher's
 * change, a continuation page, and the confirmation a clean save asks for. Only the
 * confirmation is in the middle of typing, and the buffer it meets there is newer than
 * the bytes it carries: that is the answer this decides, because taking those bytes is
 * what handed the editor an older snapshot of the document with a fresh `contentSource`
 * name, in the reader's keystrokes.
 */
test("a source the editor has accounted for never writes, in any of its shapes", () => {
  // The lemma the editor's cheap answer rests on. A render that presents bytes under a
  // source this editor already accounted for is the keystroke's own render — the parent
  // handing back the text the editor reported — and every answer the rule has for it
  // (`none`, `echo`, `stale`) writes nothing. So the editor answers that render without
  // reading the document, which is one full copy of the file per keystroke not spent.
  const shapes = [
    { label: "the model already carries it", value: "test", current: "test", reported: "test" },
    { label: "the editor's own report, coming back one beat later", value: "tes", current: "test", reported: "tes" },
    { label: "an older snapshot of the buffer the reader moved", value: "test", current: "test-more", reported: "test-more" },
    { label: "bytes the model has never seen, named by the applied source", value: "older", current: "newer", reported: "newer" },
  ];
  for (const shape of shapes) {
    const sync = documentValueSyncOf({
      value: shape.value,
      current: shape.current,
      reported: shape.reported,
      contentSource: SOURCE,
      appliedSource: SOURCE,
    });
    assert.equal(documentValueNeedsApply(sync), false, `${shape.label} answered ${sync}`);
  }
});

test("a source the editor has not accounted for is read in full", () => {
  // The other half of the same lemma: the cheap answer is only legal for an applied
  // source. A read's answer names a new source, and its shapes need the document.
  assert.equal(documentValueNeedsApply(documentValueSyncOf({
    value: "on disk", current: "typed", reported: "typed",
    contentSource: "file:/repo/a.ts|2|v3|1700000001000", appliedSource: SOURCE,
  })), true);
});

const DISK_V2 = { version: "v2", mtimeMs: 1_700_000_001_000 };
const DISK_V1 = { version: "v1", mtimeMs: 1_700_000_000_000 };

test("the first read of a document is the document", () => {
  assert.equal(readOutcomeOf({
    reason: "open", bufferIsTheReader: false, stamp: DISK_V1, base: null,
  }), "apply");
});

test("a deliberate read is the disk's word, over a buffer the reader is typing in", () => {
  // The reader pressed Reload. Their words are the tab's unsaved mark and the conflict
  // row's business; the disk asked to be seen, and a Reload that did not move the editor
  // is a button that does nothing.
  assert.equal(readOutcomeOf({
    reason: "reload", bufferIsTheReader: true, stamp: DISK_V2, base: DISK_V1,
  }), "apply");
});

test("a watcher's read of a clean buffer is applied", () => {
  assert.equal(readOutcomeOf({
    reason: "watcher", bufferIsTheReader: false, stamp: DISK_V2, base: DISK_V1,
  }), "apply");
});

test("a continuation page is applied", () => {
  assert.equal(readOutcomeOf({
    reason: "page", bufferIsTheReader: false, stamp: DISK_V2, base: DISK_V1,
  }), "apply");
});

test("a deliberate read is applied even when the disk went backwards", () => {
  // A `git checkout` of an older commit, a restore from a backup. Refusing an older
  // stamp here left the editor showing bytes the disk no longer holds.
  assert.equal(readOutcomeOf({
    reason: "watcher", bufferIsTheReader: false, stamp: DISK_V1, base: DISK_V2,
  }), "apply");
});

test("the confirmation of a clean buffer is applied, so a formatter's rewrite is seen", () => {
  // The buffer is the disk, so this read can only confirm it — and when the server
  // rewrote the file on save, those bytes are a genuine external change.
  assert.equal(readOutcomeOf({
    reason: "save-confirmation", bufferIsTheReader: false, stamp: DISK_V2, base: DISK_V2,
  }), "apply");
});

test("the confirmation of a buffer the reader moved takes the stamp, not the bytes", () => {
  // The disk's version is the newest word on it and the next write goes out against
  // it; its bytes are an older snapshot of what the reader is typing.
  assert.equal(readOutcomeOf({
    reason: "save-confirmation", bufferIsTheReader: true, stamp: DISK_V2, base: DISK_V2,
  }), "base");
});

test("a confirmation the disk left behind is dropped, stamp included", () => {
  // The confirmation read of a save that has itself been superseded: its answer is a
  // letter about a world that no longer exists, and writing it into the base is the
  // false "the file changed on disk" measured against the app's own write.
  assert.equal(readOutcomeOf({
    reason: "save-confirmation", bufferIsTheReader: false, stamp: DISK_V1, base: DISK_V2,
  }), "drop");
});

test("a confirmation older than the disk is dropped even while the reader types", () => {
  assert.equal(readOutcomeOf({
    reason: "save-confirmation", bufferIsTheReader: true, stamp: DISK_V1, base: DISK_V2,
  }), "drop");
});

test("an unversioned disk does not give a save completion the live model", () => {
  // The write answered with no version, so this read is the only word the machine has
  // about the disk and it moves the base. That is all it buys: the reader typed over the
  // buffer after that save started, and a save completion writing the disk's older
  // snapshot into the editor is the character loss wearing a server's signature.
  assert.equal(readOutcomeOf({
    reason: "save-confirmation", diskIsUnversioned: true, bufferIsTheReader: true,
    stamp: DISK_V2, base: null,
  }), "base");
});

test("an unversioned disk's confirmation of a clean buffer is applied", () => {
  assert.equal(readOutcomeOf({
    reason: "save-confirmation", diskIsUnversioned: true, bufferIsTheReader: false,
    stamp: DISK_V2, base: null,
  }), "apply");
});
