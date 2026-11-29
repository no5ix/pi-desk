/**
 * Saving a buffer from the **browser**, as close to a native save as a web page
 * is allowed to get.
 *
 * Requirement: `Ctrl+S` on an untitled tab opens the operating system's save
 * panel, the user chooses a directory and a name, and the file lands there. In
 * the desktop app that is Tauri's panel plus `/api/desktop/save`. A browser has
 * two mechanisms, and only one of them is a real dialog:
 *
 * - **File System Access API** (`window.showSaveFilePicker`, Chromium desktop:
 *   Chrome, Edge, Arc, Brave): the OS's save panel, and a `FileSystemFileHandle`
 *   that writes to the file the user chose, as often as they like, without
 *   asking again. This is the desktop gesture, and it is what this module uses
 *   wherever it exists.
 * - **An `<a download>` click** (Safari, Firefox): the browser's own save, into
 *   the browser's download folder. There is no panel, no folder choice, and no
 *   way back to the file afterwards — a page is never told where the bytes went.
 *
 * What no browser gives, in either case, is the file's **path**. A
 * `FileSystemFileHandle` names its file and never its directory, and a download
 * reports nothing at all. So a tab saved this way shows the chosen filename and
 * not the path, and the notice says where the file went in the browser's words.
 * Anything that pretended otherwise would be a path the app cannot open, read,
 * or save to again.
 *
 * Handles live in memory, keyed by tab id: they are not serializable, so a
 * reload drops them and the tab asks for the panel again. That is the browser's
 * rule, not a choice made here.
 */

/** The slice of the picker this module uses. `Window` does not declare it. */
interface WindowWithSavePicker extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    excludeAcceptAllOption?: boolean;
    types?: { description?: string; accept?: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle>;
}

/** The handle plus the name the user gave it. */
export interface BrowserSaveTarget {
  fileName: string;
  handle: FileSystemFileHandle;
}

/** True where the OS save panel is reachable from the page. */
export function supportsNativeSaveDialog(): boolean {
  return typeof window !== "undefined"
    && typeof (window as WindowWithSavePicker).showSaveFilePicker === "function";
}

/** The user cancelled (a dismissed panel is an `AbortError`), not an error. */
export function isPickerCancel(error: unknown): boolean {
  return error instanceof DOMException
    && (error.name === "AbortError" || error.name === "NotAllowedError");
}

/**
 * Open the OS save panel. Resolves with the chosen file, or null when the user
 * dismissed it — a cancelled panel leaves the document alone.
 */
export async function pickNativeSaveTarget(suggestedName: string): Promise<BrowserSaveTarget | null> {
  const picker = typeof window === "undefined"
    ? undefined
    : (window as WindowWithSavePicker).showSaveFilePicker;
  if (!picker) return null;
  const handle = await picker.call(window, {
    suggestedName: suggestedName || "Untitled-1",
    excludeAcceptAllOption: false,
  });
  return { fileName: handle.name, handle };
}

/** Write text through a handle the panel handed back (UTF-8, replacing the file). */
export async function writeWithHandle(handle: FileSystemFileHandle, text: string): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(new Blob([text], { type: "text/plain;charset=utf-8" }));
  } finally {
    await writable.close();
  }
}

const handlesByTab = new Map<string, FileSystemFileHandle>();

/** Remember a tab's chosen file, so its next save writes without a panel. */
export function rememberWebSaveHandle(tabId: string, handle: FileSystemFileHandle): void {
  if (tabId) handlesByTab.set(tabId, handle);
}

export function recallWebSaveHandle(tabId: string): FileSystemFileHandle | null {
  return handlesByTab.get(tabId) ?? null;
}

export function forgetWebSaveHandle(tabId: string): void {
  handlesByTab.delete(tabId);
}
