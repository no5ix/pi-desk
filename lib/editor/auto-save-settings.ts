import { APP_PREF_KEYS, getPref, setPref } from "../app-prefs.ts";

/**
 * Settings › Editor › Auto save — whether an editor writes a document by itself.
 *
 * The writing is `lib/editor/auto-save.ts`'s; this is the app's switch for it.
 * On (the default, the behaviour the app has always had) a buffer is written a
 * second after the last keystroke, a write left behind by a write follows it, and
 * a closing tab writes what it is holding. Off, the disk is touched only by a save
 * the reader asked for: the header's Save, Cmd+S, the conflict row's Overwrite.
 *
 * It is Pi Desk's switch, not a Monaco option: Monaco has no auto-save (it is a
 * buffer, not a document owner), and `lib/editor/settings/store.ts` keeps to ids
 * Monaco documents, so this cannot be a row of the three-layer record or a key of
 * the Settings JSON page. It sits beside that record, under its own pref key, in
 * the shape every other app preference has.
 *
 * Off is not "lost". A buffer the machine did not write keeps its draft in this
 * browser (`setDraftAndDirty` in `components/FileViewer.tsx`), its tab keeps the
 * unsaved dot, and the scratch buffer the desktop shell can write where it lies
 * keeps its temp file — that file is how an untitled buffer survives a restart,
 * not a document the reader owns, so it is written with the switch off too.
 *
 * Read at the moment of the decision, never cached at module scope: a flip in
 * Settings changes the next keystroke, in every window, with no reload.
 */

/** On is the app's long-standing behaviour, so it is the default a fresh browser gets. */
export const DEFAULT_EDITOR_AUTO_SAVE = true;

/**
 * The stored switch, with nothing invented. Only the two words this file writes
 * count; anything else (an older build, a hand-edited localStorage, a private-mode
 * read that returned nothing) is the default, not a guess at an off.
 */
export function parseEditorAutoSave(raw: string | null | undefined): boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return DEFAULT_EDITOR_AUTO_SAVE;
}

/** Whether an editor may save itself, as this browser has it set. */
export function readEditorAutoSave(): boolean {
  return parseEditorAutoSave(getPref(APP_PREF_KEYS.editorAutoSave));
}

const listeners = new Set<() => void>();
let subscribedToStorage = false;

function onStorageChange(event: StorageEvent): void {
  // Another window wrote the same key: the same switch, the same next keystroke.
  if (event.key === null || event.key === APP_PREF_KEYS.editorAutoSave) publish();
}

/** Watch the switch. The callback reads the value back; it is not handed it. */
export function subscribeEditorAutoSave(callback: () => void): () => void {
  listeners.add(callback);
  if (typeof window !== "undefined" && !subscribedToStorage) {
    window.addEventListener("storage", onStorageChange);
    subscribedToStorage = true;
  }
  return () => {
    listeners.delete(callback);
    if (typeof window !== "undefined" && listeners.size === 0 && subscribedToStorage) {
      window.removeEventListener("storage", onStorageChange);
      subscribedToStorage = false;
    }
  };
}

function publish(): void {
  for (const callback of [...listeners]) callback();
}

/**
 * Write the switch, then tell the watchers.
 *
 * The pref is written first, so a subscriber that reads it back sees the new
 * value. The watchers are the Settings page (its own switch must not lie) and a
 * test; the auto-save machine needs no subscription, because it asks the pref at
 * the moment it decides.
 */
export function writeEditorAutoSave(enabled: boolean): void {
  setPref(APP_PREF_KEYS.editorAutoSave, String(enabled === true));
  publish();
}

/** How many watchers this window has. A test uses it to prove a page subscribed. */
export function editorAutoSaveListenerCount(): number {
  return listeners.size;
}
