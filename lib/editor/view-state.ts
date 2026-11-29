/**
 * The editor's view state, kept beside the component that shows it.
 *
 * The panel renders one viewer at a time, so switching tabs unmounts the editor.
 * Monaco keeps a document's text in its own model registry, keyed by URI, which is
 * why the words survive a tab switch — and its view state (scroll, caret, selection,
 * folded regions, the visible range) lives on the **editor widget**, which is the part
 * that is unmounted. So a reader who scrolled to line 400, switched to another file to
 * check something, and came back, was back at the top of the document.
 *
 * The answer is to keep the view state where the document's identity lives: this map,
 * keyed by the same key the editor's model is keyed by. The component that owns the
 * widget puts its state here as it goes away, and the component that shows the document
 * next takes it back out. Nothing is written on a tick, a keystroke, or a scroll: the
 * capture happens at the boundary, so the tab the reader left keeps the position they
 * left it at, and the tab they return to is not overwritten by the one they left.
 *
 * The entries are bounded: a session that opens four hundred files is a day's work, and
 * a cache that grows with it is the leak the store would have caused. The cap is the
 * oldest entry leaving, which is a file the reader has not looked at in a long while.
 */

/** Monaco's opaque view state. Typed loosely: the editor's own restore accepts it. */
export type StoredEditorViewState = unknown;

const VIEW_STATE_CAP = 64;

interface ViewStateStore {
  states: Map<string, StoredEditorViewState>;
}

// `globalThis` because Next's dev reload re-instantiates modules, and a store that
// forgets on reload would report the bug as a flickering scroll position.
const store: ViewStateStore = (() => {
  const scope = globalThis as typeof globalThis & { __piEditorViewStates?: ViewStateStore };
  if (!scope.__piEditorViewStates) scope.__piEditorViewStates = { states: new Map<string, StoredEditorViewState>() };
  return scope.__piEditorViewStates;
})();

/** The widget is going away: remember where this document stood. */
export function saveEditorViewState(key: string, state: StoredEditorViewState): void {
  if (!key || state === null || state === undefined) return;
  const { states } = store;
  // Re-inserting moves the key to the end, so the eviction order is "least recently
  // shown", not "first seen".
  states.delete(key);
  states.set(key, state);
  if (states.size > VIEW_STATE_CAP) {
    const oldest = states.keys().next();
    if (!oldest.done) states.delete(oldest.value);
  }
}

/** The document is being shown: the position the reader left it at, if it is known. */
export function recallEditorViewState(key: string): StoredEditorViewState | null {
  if (!key) return null;
  return store.states.get(key) ?? null;
}

/** The document is closed: its position is nobody's business again. */
export function dropEditorViewState(key: string): void {
  if (!key) return;
  store.states.delete(key);
}

/** The keys the store holds, for the debug panel and the tests. */
export function editorViewStateKeys(): string[] {
  return [...store.states.keys()];
}

export function clearEditorViewStates(): void {
  store.states.clear();
}
