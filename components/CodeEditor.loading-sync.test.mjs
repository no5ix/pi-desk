import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./CodeEditor.tsx", import.meta.url), "utf8");

/**
 * The read's answer reaches the model, including when it lands while the read is
 * still marked in flight.
 *
 * The effect that answers the parent's `value` skips it while `loading` says the
 * file's text has not arrived — the placeholder is not a document. That skip marks
 * nothing (correctly: a placeholder is not bytes the editor applied), so the pass
 * that clears the flag has to re-run the effect, or the read's bytes are never given
 * to a model built from the placeholder. The reader then types into a buffer the file
 * never filled, and auto save writes that buffer as the file: the file's own text gone.
 *
 * `e2e/editor-document.mjs` measures the document lifecycle in a browser; this pins
 * the dependency list that makes the read's answer arrive.
 */
test("the value sync sees the loading flag", () => {
  const effect = source.slice(
    source.indexOf('  // A reload (an external change accepted by the user) sets the buffer'),
    source.indexOf("// The syntax the document is shown in"),
  );
  assert.ok(effect.length > 200, "the value-sync effect is found");
  assert.match(effect, /if \(loadingRef\.current\) \{[\s\S]*?return;\n\s*\}/,
    "a placeholder is not the document, and the effect says so");
  assert.doesNotMatch(effect.slice(effect.indexOf("if (loadingRef.current)"), effect.indexOf("const current = model.getValue();")),
    /appliedSourceRef\.current\s*=/,
    "the skipped pass marks nothing, so the bytes stay unapplied until the flag clears");
  assert.match(effect, /\}, \[value, documentId, contentSource, loading\]\);/,
    "the pass that clears the flag re-runs the effect, and the read's bytes reach the model");
});

/**
 * The keystroke's render costs no copy of the document.
 *
 * Every keystroke reports its text, React stores it, and the same text is handed back as
 * `value` — under the `contentSource` the editor already applied. All three answers the
 * rule has for that shape (`none`, `echo`, `stale`) write nothing, a lemma pinned in
 * `lib/editor/document-sync.test.mjs`, so the effect can answer it without reading the
 * model. Reading it is a full copy of the file per keystroke, on the typing path, in
 * service of a sentence that is already known.
 */
test("the keystroke's render is answered before the document is read", () => {
  const effect = source.slice(
    source.indexOf('  // A reload (an external change accepted by the user) sets the buffer'),
    source.indexOf("// The syntax the document is shown in"),
  );
  const guard = effect.indexOf("if (contentSource != null && contentSource === appliedSourceRef.current) return;");
  const read = effect.indexOf("const current = model.getValue();");
  assert.ok(guard > 0, "an accounted-for source is answered by name");
  assert.ok(read > 0, "the full evaluation is still there for a source that is new");
  assert.ok(guard < read, "the guard comes first: a keystroke costs no full-document copy");
  assert.ok(effect.split("const current = model.getValue();").length === 2,
    "the document is read in exactly one place in this effect");
});
