import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");

function functionBlock(name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = nextName ? source.indexOf(`function ${nextName}(`, start) : source.length;
  assert.notEqual(start, -1, `${name} not found`);
  assert.notEqual(end, -1, `${nextName} not found after ${name}`);
  return source.slice(start, end);
}

const viewer = functionBlock("TextFileViewer", null);

/**
 * The typing surface belongs to the document, not to the read.
 *
 * The report was "with auto save on, typing quickly loses characters". Auto save's
 * confirmation read is the one read that lands in the middle of typing, and the viewer
 * used to answer a failure of it the way it answers a failure of the first read: the
 * document's `error`, and the card. That card replaces the viewer's whole tree, and the
 * tree is where Monaco's textarea lives — every key pressed while the card is up is
 * typed into the page, never into the model, and auto save then writes the file without
 * it. The assertions below keep the card where it belongs (the first paint) and the
 * failure where the reader can read it (the header's row), with the bytes and the caret
 * left alone.
 *
 * `e2e/editor-autosave-typing.mjs` measures the same rule by typing a burst through a
 * read that fails, and counting the editor's DOM unmounts from the page.
 */
test("the cards that replace the tree are for the first paint only", () => {
  assert.match(viewer, /const firstPaint = !data && !isDeletedDiff && !\(wantsDiff && diffHasAnAnswer\);/,
    "one named condition says when the tree has nothing to show");
  assert.match(viewer, /if \(\(loading && firstPaint\) \|\| \(wantsDiff && !diffHasAnAnswer && \(diffLoading \|\| !diffResolved\)\)\) \{/,
    "the loading card only paints while the document has no bytes on screen");
  assert.match(viewer, /if \(error && firstPaint\) \{/,
    "the error card only paints while the document has no bytes on screen");
  assert.doesNotMatch(viewer, /if \(error && !isDeletedDiff\) \{/,
    "an unqualified error card replaces the tree over the reader's keystrokes: that is the lost characters");
  assert.match(viewer, /if \(firstPaint\) return null;/);
});

test("a read of a document already on screen reports its failure in the row", () => {
  // The failure is routed by what is on screen, read from a ref: the answer arrives
  // long after the render that asked for it, and the closure's `data` is the render
  // where the document had no bytes at all.
  assert.match(viewer, /const hasBytesRef = useRef\(false\);/,
    "whether the bytes are on screen is a ref, not the closure's `data`");
  assert.match(viewer, /useEffect\(\(\) => \{\n\s*hasBytesRef\.current = data !== null;\n\s*dataRef\.current = data;\n\s*\}, \[data\]\);/,
    "the ref follows the state");
  assert.match(viewer, /const fail = \(message: string\) => \{\n\s*if \(hasBytesRef\.current\) setReadFailure\(message\);\n\s*else setError\(message\);\n\s*\};/,
    "a failure of a read of a document on screen is news in the row; the card is the first paint's");
  const read = viewer.slice(viewer.indexOf("const fetchContent = useCallback("), viewer.indexOf("const autoSave = useMemo("));
  assert.match(read, /fail\(d\.error\);/, "the route's own error sentence is routed by what is on screen");
  assert.match(read, /fail\(String\(e\)\);/, "so is the transport's (a dev server that restarted, a starved connection pool)");
  assert.match(viewer, /const readFailureNotice = readFailure === null \? null : \(/,
    "the read's sentence and its Reload live once, and join whichever status shape the row is in");
  assert.match(viewer, /t\("files\.editorReadFailed", \{ message: readFailure \}\)/,
    "the row says the read failed, in the app's words");
  assert.match(viewer, /onClick=\{\(\) => void fetchContent\(filePath, \{ reason: "reload" \}\)}/,
    "and offers the read again, without handing the buffer to the disk");
  const notices = viewer.match(/\{readFailureNotice\}/g) ?? [];
  assert.ok(notices.length >= 2, `the notice is rendered in the buffer's row and the save's row (${notices.length})`);
  assert.match(viewer, /\{bufferNews \|\| \(readFailure !== null && !saveNews\) \|\| blameNotice !== null \? \(/,
    "the read's news takes the row only when nothing more urgent is on it");
  assert.match(viewer, /\) : saveNews \? \(/,
    "the conflict row keeps the row: a file that moved on disk is the decision to act on");
  assert.doesNotMatch(viewer, /className="file-editor-status" role="status"/,
    "the row's error ink is not dropped when the read's failure is what is being said");
});

test("the read's answer is decided by document-sync, in one call", () => {
  assert.match(source, /import \{ readOutcomeOf, type ReadReason \} from "@\/lib\/editor\/document-sync";/,
    "the viewer asks the rule, it does not grow one of its own");
  const read = viewer.slice(viewer.indexOf("const fetchContent = useCallback("), viewer.indexOf("const autoSave = useMemo("));
  assert.match(read, /const outcome = readOutcomeOf\(\{/,
    "apply / base-only / drop is decided in lib/editor/document-sync.ts, where the editor's writes are decided");
  assert.match(read, /bufferIsTheReader: draftRef\.current !== null,/);
  assert.match(read, /if \(outcome === "base"\) \{[\s\S]*applyBase\(stamp, \{ authoritative: baseIsAuthoritative \}\);[\s\S]*return d;/,
    "a confirmation read of a buffer the reader moved moves the base and leaves the bytes alone");
  assert.match(read, /if \(outcome === "drop"\) \{[\s\S]*setReadFailure\(null\);[\s\S]*return null;/,
    "a confirmation the disk left behind is dropped, stamp and bytes together");
  assert.match(read, /if \(outcome === "base"\) \{[\s\S]*setReadFailure\(null\);/,
    "a read that answers takes the row's failure sentence away, in every branch that answers");
  assert.match(read, /const fail = \(message: string\) => \{\n\s*if \(hasBytesRef\.current\) setReadFailure\(message\);\n\s*else setError\(message\);/,
    "with bytes on screen the failure is the row's news; the card is only ever the document that never arrived");
});

test("the save's own read names itself, and a save completion never owns the editor's bytes", () => {
  // A formatter that rewrote the file on save is visible through this read, and the
  // machine's own answer is the disk's newest word — so the read is a confirmation, and
  // it is named as one. `authoritative` describes a read's *timing*, and took the disk's
  // bytes over a buffer the reader had moved past when the server answered the write with
  // no version. The reason is the distinction the rule needs.
  const settled = viewer.indexOf("onSettled: (content, settledBase) =>");
  const stale = viewer.indexOf("onStaleSave:");
  assert.ok(settled > 0 && stale > settled);
  const block = viewer.slice(settled, stale);
  assert.match(block, /reason: "save-confirmation",/);
  assert.match(block, /diskIsUnversioned: !settledBase\?\.version,/);
  assert.doesNotMatch(viewer, /fetchContent\([^)]*authoritative/,
    "no read reaches the buffer rule through a timing flag");
});

test("every read says what it is", () => {
  // The buffer's rule is decided by the reason, so a reason has to be named wherever a
  // read is asked for. A call site that names none falls back to "open" — the disk's word,
  // and the one answer that is allowed to write the editor.
  const calls = source.match(/fetchContent\(filePath, \{[^}]*\}\)/g) ?? [];
  assert.ok(calls.length >= 6, `expected the viewer's reads to be enumerated, found ${calls.length}`);
  const unnamed = calls.filter((call) => !call.includes("reason:"));
  assert.deepEqual(unnamed, [], `reads that do not say what they are: ${unnamed.join(" | ")}`);
  const named = new Set((source.match(/reason: "([\w-]+)"/g) ?? []).map((match) => match.slice(9, -1)));
  for (const reason of ["open", "reload", "watcher", "page", "save-confirmation"]) {
    assert.ok(named.has(reason), `no call site names the reason "${reason}"`);
  }
});

test("the live document is never replaced by a full-model flush", async () => {
  // `model.setValue` / `editor.setValue` is a full-model flush: it drops the undo stack
  // with it (`_setValueFromTextBuffer`), so the reader's Cmd+Z starts eating their own
  // typing. The app's one replacement is an edit over the full range, which lands as one
  // undoable change; it is reached only for bytes the model has never carried, under the
  // name `lib/editor/document-sync.ts` gives them.
  // Every source of the live editing surface, listed rather than named by hand: a guard
  // with a hand-written list stops covering the day a file is added.
  const roots = [
    new URL("./", import.meta.url),
    new URL("../lib/editor/", import.meta.url),
    new URL("../lib/editor/markdown/", import.meta.url),
  ];
  const guarded = [];
  for (const root of roots) {
    for (const entry of await readdir(root)) {
      if (!entry.endsWith(".ts") && !entry.endsWith(".tsx")) continue;
      if (entry.endsWith(".test.mjs") || entry.endsWith(".d.ts")) continue;
      guarded.push(new URL(entry, root));
    }
  }
  assert.ok(guarded.length >= 18, `the editing surface listed ${guarded.length} sources, which is too few to be the surface`);
  for (const file of guarded) {
    const text = await readFile(file, "utf8");
    const hits = text.split("\n")
      .map((line, index) => ({ line, at: index + 1 }))
      // The Monaco surface, not a React setter that happens to be called `setValue`.
      .filter(({ line }) => /(?:model|editor|editorRef|textModel|instance|widget)[\w.]*\.setValue\s*\(/i.test(line)
        && !line.trim().startsWith("//") && !line.trim().startsWith("*"));
    assert.deepEqual(hits, [], `${file.pathname} calls a full-model flush: ${hits.map((hit) => `${hit.at}:${hit.line.trim()}`).join(" | ")}`);
  }
  const editor = await readFile(new URL("./CodeEditor.tsx", import.meta.url), "utf8");
  const applies = editor.split("\n").filter((line) => /model\.applyEdits\(/.test(line));
  assert.equal(applies.length, 2,
    `the editing surface replaces a document in exactly two places (the value sync, and the imperative replaceDocument): ${applies.join(" | ")}`);
});
