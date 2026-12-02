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
 *  - `MAX_PARKED_BYTES` — the bound for the **words** the parking lot holds. The count
 *    bound is a bound on Monaco documents, not on bytes: a dozen parked copies of a
 *    2 MB generated file is 24 MB of text the page shows nowhere, and the count says
 *    nothing about it. So the words have their own ceiling, they are handed back
 *    least-recently-shown first, and a document whose latest text is already safely
 *    somewhere else (the shell's tab record holds the buffer, or the disk holds the
 *    file) is parked **without** a copy at all — that copy was always a duplicate.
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

/**
 * How many bytes of parked document text the page may hold.
 *
 * The count bound and this bound answer two different questions. `MAX_INACTIVE_MODELS`
 * bounds live `ITextModel`s — buffer plus tokenization, undo stack and view-model, which
 * is why its number is small. This one bounds the words kept for documents whose model
 * was given back, and a count of them says nothing: one parked copy of a 3 MB minified
 * bundle is worth a hundred parked config files. A day of ordinary tabs is a few dozen
 * files of a few tens of KB, so 8 MB sits far above the ordinary and only catches the
 * marathon, exactly like the count bound.
 *
 * The bound is enforced **only where it is safe**: a parked document whose text is the
 * only copy of unsaved words is never emptied to meet it (see `textIsSafe`), and the
 * bytes it costs are reported as `parkedProtectedBytes` rather than paid for with the
 * reader's work.
 */
export const MAX_PARKED_BYTES = 8 * 1024 * 1024;

/**
 * Bytes attributed to one character of parked text.
 *
 * A JS string is UTF-16, so 2 is the honest per-character figure for words kept in a
 * plain string. (V8 keeps a Latin-1 string at one byte per character, so this is a
 * deliberate over-estimate: a budget spent on the conservative number releases more than
 * it strictly has to, and never keeps more than it says.)
 */
export const PARKED_TEXT_CHAR_BYTES = 2;

/** The estimate the budget is spent against. One place, so the accounting and the report agree. */
export function estimateParkedTextBytes(text: string | null | undefined): number {
  return typeof text === "string" ? text.length * PARKED_TEXT_CHAR_BYTES : 0;
}

/**
 * Where a document's text currently lives, reported by the shell that owns the tab.
 *
 * The registry cannot know this on its own: it holds a Monaco buffer, and the question the
 * byte budget asks — *may these words be given back?* — is about everything **outside** it.
 * The panel's tab record carries the answer: `tab.draft` is the buffer of a document with
 * unsaved edits, and `tab.filePath` with its persistence says whether the disk knows the
 * file. A scratch buffer with no path and no draft has neither, and its parked words are
 * the document.
 */
export interface EditorDocumentTextSource {
  /** The document has unsaved edits, so the disk does not answer for its text. */
  dirty: boolean;
  /** The shell's own record (the tab) holds the document's current full text. */
  shellHoldsText: boolean;
  /** The disk knows this document: reading it back answers its text. */
  diskBacked: boolean;
}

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
  /** Bytes the parked copy accounts for against `MAX_PARKED_BYTES`. 0 with no words. */
  parkedBytes: number;
  /**
   * What the shell reported about this document's text, or null when it never told us.
   * Null means *unknown*, and unknown is treated as unsafe: a budget that spends an
   * unreported document's words is a budget that eats unsaved edits.
   */
  source: EditorDocumentTextSource | null;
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
  /** The live-model bound in force. Seeded from `MAX_INACTIVE_MODELS`, movable by `configureEditorModelLimits`. */
  maxInactiveModels: number;
  /** The parked-words bound in force, in bytes. */
  maxParkedBytes: number;
  /** Bytes the parking lot holds right now, across every entry. */
  parkedBytes: number;
  /** Parked copies given back to the budget (the byte budget, or a report that the words became a duplicate). */
  releasedParked: number;
  /** Documents parked **without** a copy, because the shell's tab record or the disk already holds their text. */
  duplicateParks: number;
  /**
   * Reports the shell made for documents the registry did not yet hold.
   *
   * A tab exists before its editor has ever mounted, so the shell's answer about a
   * document's text arrives **before** the document does. Dropping it would mean the first
   * park of every ordinary file kept a copy of words the disk already owns — which is the
   * whole cost this file is about. The report is kept, addressed by key, and adopted by the
   * entry when it is born. A close removes it, so a tab id that goes away takes its report
   * with it and a reopened tab answers from a fresh report.
   */
  reported: Map<string, EditorDocumentTextSource>;
}

// `globalThis` for the same reason the view-state store is: Next's dev reload
// re-instantiates modules, and a registry that forgets on reload leaves the models it
// knew about unreachable in Monaco's own registry, which is the leak this file exists
// to close. Entries whose model was disposed behind our back are dropped on sight.
const registry: ModelRegistry = (() => {
  const scope = globalThis as typeof globalThis & { __piEditorModels?: ModelRegistry };
  if (!scope.__piEditorModels) {
    scope.__piEditorModels = {
      entries: new Map<string, ModelEntry>(),
      clock: 0,
      maxInactiveModels: MAX_INACTIVE_MODELS,
      maxParkedBytes: MAX_PARKED_BYTES,
      parkedBytes: 0,
      releasedParked: 0,
      duplicateParks: 0,
      reported: new Map<string, EditorDocumentTextSource>(),
    };
  }
  return scope.__piEditorModels;
})();

/**
 * How many outstanding shell reports the registry remembers.
 *
 * The reports are addressed by tab id, and a tab list is a bounded thing — this is the
 * guard against a shell that reports for ids that will never open a document, not a budget
 * the app has to tune. Past it the oldest report goes, and the document it describes parks
 * with its words, the safe direction.
 */
const MAX_REPORTED_SOURCES = 512;

/**
 * Move the bounds. A test's harness, and the seam a future setting would use.
 *
 * Not a tuning knob for the app: the defaults are the measured ones, and a bound nobody
 * can read is how a budget becomes folklore.
 */
export function configureEditorModelLimits(limits: { maxInactiveModels?: number; maxParkedBytes?: number }): void {
  if (typeof limits.maxInactiveModels === "number" && Number.isFinite(limits.maxInactiveModels) && limits.maxInactiveModels >= 0) {
    registry.maxInactiveModels = Math.floor(limits.maxInactiveModels);
  }
  if (typeof limits.maxParkedBytes === "number" && Number.isFinite(limits.maxParkedBytes) && limits.maxParkedBytes >= 0) {
    registry.maxParkedBytes = Math.floor(limits.maxParkedBytes);
    enforceParkedBudget();
  }
}

const entryOf = (key: string) => registry.entries.get(key) ?? null;

/** Forget an entry whose model is gone (a disposed Monaco instance behind a dev reload). */
const isStale = (entry: ModelEntry) => entry.model !== null && entry.model.isDisposed();

function disposeEntry(entry: ModelEntry): void {
  if (entry.model && !entry.model.isDisposed()) entry.model.dispose();
  entry.model = null;
  registry.parkedBytes -= entry.parkedBytes;
  entry.parkedBytes = 0;
  entry.parked = null;
}

/**
 * Whether an entry's parked words may be given back.
 *
 * Safe means the document's **latest** text is reachable somewhere the budget does not
 * have to pay for: the shell's tab record holds the buffer of a document with unsaved
 * edits, or the disk holds a clean file the reader never touched. Everything else is the
 * only copy — an unsaved document the shell did not report a buffer for, a scratch buffer
 * with no path and no draft, a document the shell has never told us about — and its words
 * stay. This is the whole data-integrity rule of the file: the budget releases duplicates,
 * never originals.
 */
function textIsSafe(entry: ModelEntry): boolean {
  const source = entry.source;
  if (!source) return false;
  if (source.shellHoldsText) return true;
  return !source.dirty && source.diskBacked;
}

/**
 * Give an entry's parked words back to the budget.
 *
 * The model is already gone, so the words are the whole cost. The entry itself stays: a
 * document with no tab is a closed document, and `closeEditorDocument` is what removes it.
 */
function releaseParkedText(entry: ModelEntry): void {
  if (!entry.parked) return;
  registry.parkedBytes -= entry.parkedBytes;
  entry.parkedBytes = 0;
  entry.parked = null;
  registry.releasedParked += 1;
}

/**
 * Hand parked words back until the parking lot is inside its byte budget.
 *
 * Least recently shown first, and only where `textIsSafe` says the words are a duplicate.
 * When the entries left over the budget all hold originals the budget is **not** met, and
 * that is the answer, not a bug: `parkedProtectedBytes` in `editorModelStats` names the
 * bytes that cannot be released, and the reader keeps their unsaved work. A budget paid
 * for with a lost edit is the worse outage of the two, which is why this loop refuses
 * rather than evicting.
 */
function enforceParkedBudget(): void {
  while (registry.parkedBytes > registry.maxParkedBytes) {
    let victim: ModelEntry | null = null;
    for (const entry of registry.entries.values()) {
      if (entry.parkedBytes <= 0 || !entry.parked) continue;
      // An editor is showing this document: its model is live, and its parked copy is
      // what the next acquire of a document being replaced falls back to.
      if (entry.refs > 0) continue;
      if (!textIsSafe(entry)) continue;
      if (!victim || entry.releasedAt < victim.releasedAt) victim = entry;
    }
    if (!victim) break;
    releaseParkedText(victim);
  }
}

/**
 * Park the least recently shown models down to the live-model bound.
 *
 * Only a document no editor is showing is a candidate. The words come with it **only when
 * nothing else holds them**: a document the shell reported a buffer for (its tab carries
 * the unsaved text) and a clean file the disk knows are parked as a name and a language,
 * because a second copy of those words is bytes that buy the reader nothing. Anything the
 * shell has not accounted for is parked with its words, as it always was.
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
  let over = inactive.length - registry.maxInactiveModels;
  if (over <= 0) {
    // The count bound is met; the words can still be over their own.
    enforceParkedBudget();
    return;
  }
  // Least recently released first. The registry's insertion order is "first shown", which
  // is not the reader's order, so the clock decides and ties cannot happen: every release
  // takes the next number.
  inactive.sort((a, b) => a[1].releasedAt - b[1].releasedAt);
  for (const [, entry] of inactive) {
    if (over <= 0) break;
    const model = entry.model;
    if (!model || model.isDisposed()) continue;
    entry.language = model.getLanguageId();
    if (textIsSafe(entry)) {
      // The words live somewhere the budget does not pay for: park the document, not its text.
      registry.parkedBytes -= entry.parkedBytes;
      entry.parkedBytes = 0;
      entry.parked = null;
      registry.duplicateParks += 1;
    } else {
      const text = model.getValue();
      entry.parked = { text, language: entry.language };
      registry.parkedBytes -= entry.parkedBytes;
      entry.parkedBytes = estimateParkedTextBytes(text);
      registry.parkedBytes += entry.parkedBytes;
    }
    model.dispose();
    entry.model = null;
    over -= 1;
  }
  enforceParkedBudget();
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
      // The words come from the parking lot when it holds them — they are the newest the
      // reader left, undo stack and all. A document parked **without** words was parked as
      // a duplicate: the caller's `source.value` is the shell's own answer (its tab's
      // buffer, or a fresh read of the file) and it is the newest copy, not an older
      // snapshot. Preferring a stale parked copy over it is the regression this avoids.
      current.model = monaco.editor.createModel(
        parked ? parked.text : source.value,
        language,
        editorModelUri(monaco, key),
      );
      registry.parkedBytes -= current.parkedBytes;
      current.parkedBytes = 0;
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
    parkedBytes: 0,
    // The shell's answer, when it made one before this document existed: a tab's report
    // describes the document from the moment the tab opens, and the first park of an
    // ordinary file is the one that matters most.
    source: registry.reported.get(key) ?? null,
    releasedAt: 0,
    closed: false,
  });
  return model;
}

/**
 * The shell's report on where a document's text lives.
 *
 * Called by the owner of the tab record (the panel's shell) when a tab's buffer or dirty
 * state moves, and for every tab when the list changes. The registry spends the answer on
 * two decisions: what a park has to keep, and what the byte budget may hand back. A report
 * that a document went clean is acted on at once — the disk now holds words the parking
 * lot was carrying, so those bytes are freed immediately, and a save is what makes a
 * parked document free.
 */
export function reportEditorDocumentText(key: string, source: EditorDocumentTextSource): void {
  if (!key) return;
  const entry = entryOf(key);
  if (!entry) {
    // The tab exists before its editor ever mounted, so this is the ordinary order. Keep
    // the answer for the document that is coming, and do not open a document here.
    const previous = registry.reported.get(key);
    if (
      previous
      && previous.dirty === source.dirty
      && previous.shellHoldsText === source.shellHoldsText
      && previous.diskBacked === source.diskBacked
    ) {
      return;
    }
    registry.reported.set(key, { ...source });
    while (registry.reported.size > MAX_REPORTED_SOURCES) {
      const oldest = registry.reported.keys().next();
      if (oldest.done) break;
      registry.reported.delete(oldest.value);
    }
    return;
  }
  const previous = entry.source;
  if (
    previous
    && previous.dirty === source.dirty
    && previous.shellHoldsText === source.shellHoldsText
    && previous.diskBacked === source.diskBacked
  ) {
    return;
  }
  entry.source = { ...source };
  // Words that became a duplicate are given back now, not at the next park.
  if (entry.parked && textIsSafe(entry)) releaseParkedText(entry);
  enforceParkedBudget();
}

/** The source the registry believes for `key`, for the checks. Null means "never reported". */
export function editorDocumentTextSource(key: string): EditorDocumentTextSource | null {
  return entryOf(key)?.source ?? registry.reported.get(key) ?? null;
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
    // same id: a closed document leaves no row behind — and no standing report either,
    // which is how a reopened tab is not judged by the buffer the closed tab left.
    registry.reported.delete(key);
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
  registry.reported.delete(key);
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
  /** Bytes the parked copies account for, across every entry. */
  parkedBytes: number;
  /** The parked-words byte budget in force. */
  maxParkedBytes: number;
  /** The live-model count bound in force. */
  maxInactiveModels: number;
  /** Parked copies released (the byte budget, or a report that the words became a duplicate). */
  releasedParked: number;
  /** Documents parked without a copy, because the shell's tab record or the disk already holds their text. */
  duplicateParks: number;
  /** Parked documents still holding a copy of their words. */
  parkedWithText: number;
  /** Shell reports kept for documents the registry does not hold yet (open tabs, no editor mounted). */
  reportedSources: number;
  /**
   * Bytes over the budget that **cannot** be released, because every parked copy left
   * over is the only copy of unsaved words. Non-zero is the budget saying "not strictly
   * enforceable for these documents" out loud; a silently-enforced budget is a lost edit.
   */
  parkedProtectedBytes: number;
}

export function editorModelStats(monaco?: MonacoModule | null): EditorModelStats {
  let active = 0;
  let inactive = 0;
  let parked = 0;
  let closed = 0;
  let parkedWithText = 0;
  let protectedBytes = 0;
  for (const entry of registry.entries.values()) {
    if (entry.parked) {
      parkedWithText += 1;
      if (!textIsSafe(entry)) protectedBytes += entry.parkedBytes;
    }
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
    parkedBytes: registry.parkedBytes,
    maxParkedBytes: registry.maxParkedBytes,
    maxInactiveModels: registry.maxInactiveModels,
    releasedParked: registry.releasedParked,
    duplicateParks: registry.duplicateParks,
    parkedWithText,
    reportedSources: registry.reported.size,
    parkedProtectedBytes: Math.max(0, protectedBytes),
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
  registry.parkedBytes = 0;
  registry.releasedParked = 0;
  registry.duplicateParks = 0;
  registry.reported.clear();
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
