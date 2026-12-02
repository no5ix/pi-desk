/**
 * The editor's text models, owned by the **document**, not by the widget that shows it.
 *
 * Monaco keeps every model with a uri in one page-global registry
 * (`monaco.editor.getModels()`), and `editor.dispose()` does not take a model with it:
 * the standalone editor disposes only the model it created itself (its
 * `_postDetachModelCleanup` asks `_ownsModel`, and passing a model to `create()` makes
 * that false). So a model's lifetime is nobody's business by default, and the panel
 * needs a policy, because of how it is built:
 *
 *  - The panel renders **one** viewer per editor group. Switching tabs unmounts the
 *    widget, so the widget cannot be the model's owner — the words, the undo stack and
 *    the language would leave with it, and a reader who typed in `a.ts`, switched to
 *    `b.ts` and came back would find their edit gone.
 *  - Every file the reader opens during a day registers a model and never unregisters
 *    it. Two hundred files opened and closed is two hundred live `ITextModel`s, each
 *    with its own text buffer, tokenization, undo stack and view-model, for the rest of
 *    the page's life. Nothing in the app refers to them any more.
 *
 * So ownership is split where the app's knowledge is split:
 *
 *  - `acquireEditorModel` / `releaseEditorModel` — the **editor** is the owner of a
 *    *reference*. A model with a live editor on it is never disposed, and the pair is
 *    the refcount that makes "two editors, one document" (a split panel) safe.
 *  - `closeEditorDocument` / `closeEditorDocumentsNotIn` — the **shell** is the owner of
 *    the *document*, because only the shell knows a tab was closed for good as opposed
 *    to switched away from. Closing disposes.
 *  - `MAX_INACTIVE_MODELS` — the bound for the documents that stay open but are not on
 *    screen. Past it the least recently shown model is **parked**: its model is
 *    disposed, its words and language are kept. A parked document comes back with its
 *    text intact (its undo stack does not — that lives in the model and is the one
 *    thing this bound spends), so a tab the reader walked away from hours ago costs
 *    bytes, not a live document.
 *
 * The initial model a bare `monaco.editor.create()` makes for itself is not this
 * registry's to collect: Monaco disposes it the moment `setModel` detaches it, because
 * the editor owns that one. The editor here is created **with** the document's model,
 * so that temporary copy of the file is never made at all.
 */
import type * as Monaco from "monaco-editor/esm/vs/editor/editor.api";

import { dropEditorViewState } from "./view-state";

type MonacoModule = typeof Monaco;
type ITextModel = Monaco.editor.ITextModel;

/**
 * How many documents may keep a live model while none of them is on screen.
 *
 * Generous on purpose: a day's work happens inside a dozen open tabs, and an eviction
 * spends the document's undo stack, so the bound has to sit far above ordinary use and
 * only catch the marathon. Each live model is a text buffer plus its tokenization, undo
 * stack and view-model, so 24 of them is a bounded, predictable ceiling instead of one
 * model per file the reader ever looked at.
 */
export const MAX_INACTIVE_MODELS = 24;

/** The scheme the panel's documents live under. One place, because the key is the document's identity. */
export const EDITOR_MODEL_SCHEME = "inmemory://pi-desk.editor/";

/**
 * The model's uri for a document key.
 *
 * The key is the **tab id**, and it cannot be the path: a temp file and a file the
 * browser picked have none, and keying them by `Uri.file("")` gave every pathless tab
 * one shared model — text typed in `Untitled-2` appeared in `Untitled-1`.
 */
export function editorModelUri(monaco: MonacoModule, key: string) {
  return monaco.Uri.parse(`${EDITOR_MODEL_SCHEME}${encodeURIComponent(key)}`);
}

interface ModelEntry {
  /** The live model, or null when the document is parked and only its words are kept. */
  model: ITextModel | null;
  /** Editors currently showing this document. A model is never disposed above a live editor. */
  refs: number;
  /** The language the model was last set to, so a parked document is rebuilt in the same mode. */
  language: string;
  /** The words kept while parked. This is the unsaved buffer of a tab nobody is looking at. */
  parked: { text: string; language: string } | null;
  /**
   * The LRU's clock: the sequence number of the release that last left this document
   * unsupervised. A counter, not `Date.now()`: a burst of tab switches happens inside one
   * millisecond, and a clock that ties gives an order that is not the reader's. The
   * smallest number is the document nobody has looked at longest.
   */
  releasedAt: number;
  /**
   * The tab was closed while an editor still showed it. Disposal is owed to that
   * editor's release, and the entry must not be parked as an ordinary inactive document
   * in the meantime: nobody will look at it again.
   */
  closed: boolean;
}

interface ModelRegistry {
  entries: Map<string, ModelEntry>;
  /** The LRU clock. One counter for the page, because the order has to be comparable. */
  clock: number;
}

// `globalThis` for the same reason the view-state store is: Next's dev reload
// re-instantiates modules, and a registry that forgets on reload leaves the models it
// knew about unreachable in Monaco's own registry, which is the leak this file exists
// to close. Entries whose model was disposed behind our back are dropped on sight.
const registry: ModelRegistry = (() => {
  const scope = globalThis as typeof globalThis & { __piEditorModels?: ModelRegistry };
  if (!scope.__piEditorModels) scope.__piEditorModels = { entries: new Map<string, ModelEntry>(), clock: 0 };
  return scope.__piEditorModels;
})();

const entryOf = (key: string) => registry.entries.get(key) ?? null;

/** Forget an entry whose model is gone (a disposed Monaco instance behind a dev reload). */
const isStale = (entry: ModelEntry) => entry.model !== null && entry.model.isDisposed();

function disposeEntry(entry: ModelEntry): void {
  if (entry.model && !entry.model.isDisposed()) entry.model.dispose();
  entry.model = null;
  entry.parked = null;
}

/**
 * Park the least recently shown models down to the bound.
 *
 * Only a document no editor is showing is a candidate, and the words are kept: a tab
 * the reader left is not a tab to lose the text of.
 */
function pruneInactiveModels(): void {
  const inactive: [string, ModelEntry][] = [];
  for (const [key, entry] of registry.entries) {
    // A closed document is not "inactive awaiting its next viewer": it is owed a
    // disposal, and the LRU is not the way it gets there.
    if (!entry.closed && entry.refs === 0 && entry.model !== null && !entry.model.isDisposed()) {
      inactive.push([key, entry]);
    }
  }
  let over = inactive.length - MAX_INACTIVE_MODELS;
  if (over <= 0) return;
  // Least recently released first. The registry's insertion order is "first shown", which
  // is not the reader's order, so the clock decides and ties cannot happen: every release
  // takes the next number.
  inactive.sort((a, b) => a[1].releasedAt - b[1].releasedAt);
  for (const [, entry] of inactive) {
    if (over <= 0) break;
    const model = entry.model;
    if (!model || model.isDisposed()) continue;
    entry.parked = { text: model.getValue(), language: model.getLanguageId() };
    entry.language = entry.parked.language;
    model.dispose();
    entry.model = null;
    over -= 1;
  }
}

/**
 * The model for `key`, with one more editor about to show it.
 *
 * An existing model is reused **as it stands**: its text, its undo stack, its language
 * and its indentation settings are the document's, and a reader who switched tabs to
 * check something comes back to the buffer they left, not to the bytes the parent
 * happened to render. A parked document is rebuilt from the words it left behind, and a
 * document nobody has shown takes `value`.
 */
export function acquireEditorModel(
  monaco: MonacoModule,
  key: string,
  source: { value: string; language: string },
): ITextModel {
  const existing = entryOf(key);
  if (existing && isStale(existing)) {
    registry.entries.delete(key);
  }
  const current = entryOf(key);
  if (current) {
    current.refs += 1;
    // A tab closed and reopened under the same id is an open document again: the
    // disposal it was owed is cancelled, and its model comes back to the reader.
    current.closed = false;
    if (!current.model || current.model.isDisposed()) {
      const parked = current.parked;
      const language = parked?.language ?? current.language;
      current.model = monaco.editor.createModel(
        parked ? parked.text : source.value,
        language,
        editorModelUri(monaco, key),
      );
      current.parked = null;
      current.language = language;
    }
    return current.model;
  }
  const model = monaco.editor.createModel(source.value, source.language, editorModelUri(monaco, key));
  registry.entries.set(key, {
    model,
    refs: 1,
    language: source.language,
    parked: null,
    releasedAt: 0,
    closed: false,
  });
  return model;
}

/**
 * An editor stopped showing `key` (it switched documents, or it was unmounted).
 *
 * The model stays alive: the document is open, and its words, its undo stack and its
 * language are what the next viewer of that tab needs. It becomes the LRU's candidate
 * the moment no editor is showing it.
 */
export function releaseEditorModel(key: string): void {
  if (!key) return;
  const entry = entryOf(key);
  if (!entry) return;
  if (entry.refs > 0) entry.refs -= 1;
  if (entry.refs > 0) return;
  entry.releasedAt = ++registry.clock;
  if (entry.closed) {
    // The tab closed while this editor was on the model, and this is the moment the
    // model is free to go.
    disposeEntry(entry);
    registry.entries.delete(key);
    return;
  }
  pruneInactiveModels();
}

/**
 * The document is closed for good: its model goes, and so does the view state kept for
 * it. A model an editor is still showing is **not** disposed above it — the entry is
 * closed, and the editor's own `releaseEditorModel` finishes the disposal.
 */
export function closeEditorDocument(key: string): void {
  if (!key) return;
  const entry = entryOf(key);
  if (!entry) {
    // Nothing to dispose, but the tab is gone, and the position store is keyed by the
    // same id: a closed document leaves no row behind.
    dropEditorViewState(key);
    return;
  }
  if (entry.refs > 0) {
    // The widget is still on it. Its teardown releases the reference, and that is the
    // moment the model can go; disposing it here would pull the buffer out from under a
    // live editor.
    entry.closed = true;
    dropEditorViewState(key);
    return;
  }
  disposeEntry(entry);
  registry.entries.delete(key);
  dropEditorViewState(key);
}

/**
 * Close every document the panel no longer holds a tab for.
 *
 * The shell's tab list is the one list of open documents, and there are a dozen ways to
 * leave it — close one, close to the right, close the group, close the others, a temp
 * tab converted over a duplicate, a workspace reset. Naming each of them is a list that
 * a new close path silently misses, so the rule is stated once against the list itself:
 * a document with no tab is a closed document.
 */
export function closeEditorDocumentsNotIn(openKeys: ReadonlySet<string>): void {
  for (const key of [...registry.entries.keys()]) {
    if (!openKeys.has(key)) closeEditorDocument(key);
  }
}

/** What the registry holds, for the debug panel and the checks. */
export interface EditorModelStats {
  /** Documents the registry knows about, parked and closed included. */
  documents: number;
  /** Documents an editor is showing (a closed one included, if its editor has not gone). */
  active: number;
  /** Open documents with a live model and no editor on it. */
  inactive: number;
  /** Open documents whose model was given back and whose words are kept. */
  parked: number;
  /** Tabs closed while an editor still showed them, owed a disposal. */
  closed: number;
  /** Models in Monaco's own registry: the number a leak moves. */
  monacoModels: number;
}

export function editorModelStats(monaco?: MonacoModule | null): EditorModelStats {
  let active = 0;
  let inactive = 0;
  let parked = 0;
  let closed = 0;
  for (const entry of registry.entries.values()) {
    // `closed` is its own axis: a closed document may still be showing in an editor, and
    // the number a reader wants is "how many disposals are owed".
    if (entry.closed) {
      closed += 1;
      if (entry.refs > 0) active += 1;
      continue;
    }
    if (entry.refs > 0) active += 1;
    else if (entry.model) inactive += 1;
    else parked += 1;
  }
  return {
    documents: registry.entries.size,
    active,
    inactive,
    parked,
    closed,
    monacoModels: monaco ? monaco.editor.getModels().length : -1,
  };
}

/** The document keys the registry holds, for the checks. */
export function editorModelKeys(): string[] {
  return [...registry.entries.keys()];
}

/** Every model in Monaco's registry, by uri. The test's view of the same fact. */
export function monacoModelUris(monaco: MonacoModule): string[] {
  return monaco.editor.getModels().map((model) => model.uri.toString());
}

/** Give every model back. A test's reset, never a production path. */
export function clearEditorModels(): void {
  for (const entry of registry.entries.values()) disposeEntry(entry);
  registry.entries.clear();
}

/**
 * A debug affordance, beside the file listing cache's. The registry's numbers are the
 * ones that answer "did the editor give the memory back", and nothing in the page shows
 * them, so they go where a probe can read them.
 */
if (typeof window !== "undefined") {
  const scope = window as unknown as { __piEditorModels?: () => EditorModelStats };
  scope.__piEditorModels = () => editorModelStats();
}
