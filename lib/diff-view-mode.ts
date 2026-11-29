import { APP_PREF_KEYS, getPref, setPref } from "./app-prefs.ts";

/**
 * The app's diff display mode: the one place that decides whether a diff paints
 * as one column or as two.
 *
 * It is a framework-free store, not a hook, because every diff surface has to
 * agree with it: the chat's patch cards, the file panel's Diff tab, a "Select
 * for Compare" tab, a commit's diff in the Git view and the Git dialogs'
 * branch-compare patch. A store behind a hook cannot be read by a plain module,
 * so each surface grew its own local default — and the setting stopped being the
 * setting. `hooks/useDiffViewMode.ts` is the React binding of this file, and the
 * writer's `publish` is what repaints every diff that is already open.
 *
 * The value lives under `APP_PREF_KEYS.diffViewMode` in the app's own prefs
 * layer, so it survives a reload and reaches the other windows of the same
 * browser (a `storage` event, wired in the hook's subscription).
 */
export type DiffViewMode = "split" | "unified";

/** Two columns are the app's default: a diff is a pair of sides, and a reader who
 *  wants the patch as written says so once and keeps it. */
export const DEFAULT_DIFF_VIEW_MODE: DiffViewMode = "split";

const VALID: readonly DiffViewMode[] = ["split", "unified"];

export function isDiffViewMode(value: unknown): value is DiffViewMode {
  return VALID.includes(value as DiffViewMode);
}

/** The stored mode, or the default. A value from an older build, a hand-edited
 *  localStorage, or a private-mode read that returned nothing all land on the
 *  default rather than on an unset layout. */
export function readDiffViewMode(): DiffViewMode {
  const value = getPref(APP_PREF_KEYS.diffViewMode);
  return isDiffViewMode(value) ? value : DEFAULT_DIFF_VIEW_MODE;
}

/**
 * The layout a diff paints in, given the setting and the surface it is drawn on.
 *
 * Two columns of code do not fit a phone, and the app's rule (upstream #1325) is
 * that a phone reads every patch as one column. The clamp belongs here, in front
 * of every renderer, so the chat's cards and the file panel's Diff tab answer a
 * narrow window the same way. It is pure, because the rule is worth a test.
 */
export function resolveDiffLayout(
  mode: DiffViewMode,
  options: { narrow?: boolean } = {},
): DiffViewMode {
  return options.narrow ? "unified" : mode;
}

const listeners = new Set<() => void>();
let subscribedToStorage = false;

function onStorageChange(event: StorageEvent): void {
  // Another window wrote the same key: the same setting, the same repaint.
  if (event.key === null || event.key === APP_PREF_KEYS.diffViewMode) publish();
}

export function subscribeDiffViewMode(callback: () => void): () => void {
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
 * Write the mode, then tell every diff about it.
 *
 * The order is the point: the pref is written first, so a subscriber that reads
 * the mode back sees the new value. A component that wrote the pref itself and
 * notified nothing is how the setting ended up ignored by the views that were
 * already open.
 */
export function writeDiffViewMode(mode: DiffViewMode): void {
  if (!isDiffViewMode(mode)) return;
  setPref(APP_PREF_KEYS.diffViewMode, mode);
  publish();
}

/** How many surfaces are listening. A test uses it to prove a diff view subscribed. */
export function diffViewModeListenerCount(): number {
  return listeners.size;
}
