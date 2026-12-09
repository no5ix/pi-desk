import type { editor } from "monaco-editor/esm/vs/editor/editor.api";

/**
 * The Diff view's two documents: their addresses, and their release.
 *
 * `monaco.editor.createModel(uri)` registers a document in Monaco's **page-global**
 * registry, and the URI is its key. Two consequences the file panel felt:
 *
 *  - A URI naming only the file's **last segment** makes `src/index.ts` and
 *    `tests/index.ts` ask for the same key. Asking for a URI the registry already
 *    holds throws, so the second Diff view of a same-named pair fell to its "no
 *    diff" state — the pane, not the data, was the victim.
 *  - A model the owner never disposes stays in that registry for the page's life.
 *    The Diff tab's pair was created per open and released by nobody, so opening
 *    and closing the tab all day accumulated one pair per open — two file texts
 *    each, on the largest files the panel opens — and the leaked URI blocked the
 *    next pair of the same file.
 *
 * So the address is the whole normalized path, per segment escaped, under a side's
 * own scheme, inside one pair's authority; the release is one function every caller
 * asks; and the pair's documents are guarded against a line number the text has
 * given up (`guardDiffModelLineReads`). This is the widget's ownership rule written
 * down in one place, beside the worker module for the same reason
 * (`monaco-worker-environment.ts`).
 */

/** One side of a Diff view's pair. */
export type DiffModelSide = "original" | "modified";

/** A model, in the shape this module releases. */
export type DiffModel = editor.ITextModel;

/**
 * The URI of one side of one pair.
 *
 * `pairId` is a monotonic number the widget owns: two Diff views of one path (the
 * same file in two editor groups, a comparison beside a git diff) and a refresh
 * that swaps a pair for a new one all need addresses that are not already taken.
 * A counter, not a random id: mounted in the same order, two views answer with the
 * same URIs, and nothing is stored about them.
 *
 * The scheme is never `file:`: the `Edit` panel's documents live in that space, and
 * a Diff view must never take over an open editor's document.
 */
export function diffModelUri(filePath: string | null, side: DiffModelSide, pairId: number): string {
  const encoded = (filePath ?? "")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .map(encodeURIComponent)
    .join("/");
  return `diff-${side}://pair${pairId}${encoded.length > 0 ? `/${encoded}` : ""}`;
}

/** The line-taking readers a stale diff can ask past the document's end. */
const GUARDED_LINE_READS = [
  "getLineMaxColumn",
  "getLineMinColumn",
  "getLineLength",
  "getLineContent",
  "getLineFirstNonWhitespaceColumn",
  "getLineLastNonWhitespaceColumn",
] as const;

/**
 * A Diff pair's documents answer a line number the document no longer has with its
 * **last line**, and never throw.
 *
 * Monaco computes the diff in its editor worker, so the change list it paints lags
 * the text by one computation. The Diff pane's right column is the file, and a
 * keystroke that takes lines away — select-all and Delete is the shortest way —
 * lands in the model **before** the worker's answer for the new text does. The old
 * change list then names lines the document has given up, and the widget's change
 * gutter renders from that list: `EditorGutter.render` asks
 * `getBottomForLineNumber(mapping.modified.end - 1)`, `CodeEditorWidget` asks the
 * model `getLineMaxColumn(line)`, and `TextModel` throws `Illegal value for
 * lineNumber` inside Monaco's own render transaction. The reader's report is a crash
 * overlay over a diff they were typing in, with the whole render pass dead
 * (`getLineMaxColumn` → `getBottomForLineNumber` → `EditorGutter.render`).
 *
 * Monaco guards the range's **start** the same way (`startLineNumber <= lineCount`
 * in its own gutter code) and leaves its **end** unguarded, so the app guards the
 * documents it owns. The baseline moves too — the pane writes a refetched baseline
 * into the left document under a live diff (`currentOriginal.setValue(original)` in
 * `MonacoDiffView`), which is the same shrink on the other side — so both sides of
 * the pair are guarded. The guard is an own property of the model instance, never
 * the prototype: the `Edit` panel's documents keep `TextModel`'s strict answer, so a
 * bad line number in the app's own code stays the bug it is.
 */
export function guardDiffModelLineReads<Model extends DiffModel>(model: Model): Model {
  for (const method of GUARDED_LINE_READS) {
    const read = model[method].bind(model) as (lineNumber: number) => unknown;
    Object.defineProperty(model, method, {
      value: (lineNumber: number) => read(lineOfDocument(model, lineNumber)),
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  return model;
}

/**
 * The line to ask about: the one named, held inside the document. `getLineCount()`
 * is read at the call, so a document that grows and shrinks under the guard is
 * guarded against the text it has **now**.
 *
 * A number that is not one (`NaN` from arithmetic on a missing range) goes to the
 * last line: `NaN` slips past `TextModel`'s own bounds test (`NaN < 1` and `NaN > n`
 * are both false) and reaches the line projection as garbage.
 */
function lineOfDocument(model: DiffModel, lineNumber: number): number {
  if (!Number.isFinite(lineNumber)) return model.getLineCount();
  const line = Math.trunc(lineNumber);
  return Math.min(Math.max(line, 1), model.getLineCount());
}

/**
 * Release models.
 *
 * `dispose()` on an already-disposed model is a no-op in Monaco, and a model the
 * widget gave up first must never throw out of an effect — a throw in a cleanup
 * leaves the rest of the pair, and the next effect, unreleased.
 */
export function disposeDiffModels(models: readonly DiffModel[]): void {
  for (const model of models) {
    try {
      model.dispose();
    } catch {
      // Already gone with the widget's swap. Nothing left to release.
    }
  }
}
