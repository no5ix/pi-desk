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
 * own scheme, inside one pair's authority; and the release is one function every
 * caller asks. This is the widget's ownership rule written down in one place,
 * beside the worker module for the same reason (`monaco-worker-environment.ts`).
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
