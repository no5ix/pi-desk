/**
 * Where a document's text lives, and what a Save is therefore allowed to promise.
 *
 * The panel's tabs are a list of names, and the list mixes things that save in
 * different ways. The app owns the workspace folder and writes a path inside it
 * through the server. The native shell hands out a real file the user pointed at,
 * outside that folder. A browser picks a file and hands over its bytes — and in the
 * browsers that implement the file-access API, a live handle that can write back;
 * in the others, bytes and a name and no way home. A buffer the app made has no
 * path at all.
 *
 * A tab that only carries `kind: "untitled"` and an optional path cannot tell those
 * apart, and the difference is what a Save is allowed to say. `Untitled-3` with a
 * path is a scratch buffer that has been saved; a picked file with a name is a
 * document whose Save has to open a panel every time. The name is not the fact, the
 * persistence is.
 */
export type DocumentPersistence =
  /** A path inside a folder the app owns. Save writes through the server. */
  | "workspace-file"
  /** A path the native shell handed out. Save writes through the shell. */
  | "native-file"
  /** A browser-picked file with a live handle. Save writes back through the handle. */
  | "browser-file-handle"
  /** A browser-picked file with no way back. Save can only write a new file. */
  | "browser-file-readonly"
  /** Text with no path. Save asks where to put it. */
  | "scratch";

/** A document whose Save has somewhere to write. A scratch buffer does not. */
export function hasWritableTarget(persistence: DocumentPersistence | undefined): boolean {
  return persistence !== "scratch";
}

/**
 * A Save that must open the OS panel: the document has no place of its own, or its
 * place is bytes in a browser that cannot write them back.
 *
 * `hasTarget` is the document's own place, which is not only a path: a file the
 * browser picked lives at the handle the browser handed for it, and that handle
 * writes the file where it lies. A document with a live target never sees a panel —
 * `Cmd/S+S` writes itself, and the control is called "Save", because that is what
 * it does. The flag is the pair the shell answers for: a path on this server, or the
 * handle this page holds for the tab (`lib/browser-save.ts`).
 */
export function needsSaveTarget(
  persistence: DocumentPersistence | undefined,
  hasTarget: boolean,
): boolean {
  if (!hasTarget) return true;
  return persistence === "browser-file-readonly" || persistence === "scratch";
}

/**
 * A document the disk does not know. Its tab is its file, and Save is the act that
 * gives it a path, so the save-shortcut handler routes it to Save As.
 *
 * A browser-picked file is a pathless document in the same sense: the browser
 * reported a name and bytes, and the tab keeps them, and no read-back exists.
 */
export function isPathlessDocument(
  persistence: DocumentPersistence | undefined,
  filePath: string,
): boolean {
  if (filePath) return false;
  return persistence !== "native-file" && persistence !== "browser-file-handle";
}

/**
 * A Save that writes where the document already lives, with no panel.
 *
 * `hasTarget` is the document's own place: a path, or the handle the browser handed
 * for this tab. A picked file in a browser with no file-access API has a name and
 * bytes and no way home, and a Save that said it had written that file would be a
 * lie with a check mark on it — the tab's label is not the target.
 */
export function writesThroughShell(
  persistence: DocumentPersistence | undefined,
  hasTarget: boolean,
): boolean {
  if (!hasTarget) return false;
  return persistence !== "browser-file-readonly" && persistence !== "scratch";
}

/**
 * The sentence the header shows where a file shows its folders.
 *
 * `null` means the header shows the folders, which is right for every document that
 * has a path on disk. The other documents say what they are, in the space a path
 * would occupy, because the fact matters before Save is pressed.
 */
export function persistencePathNoteKey(
  persistence: DocumentPersistence | undefined,
  filePath: string,
): string | null {
  if (filePath) return null;
  if (persistence === "browser-file-readonly" || persistence === "browser-file-handle") {
    return "files.noPathBrowserPicked";
  }
  return "files.noPathUntitled";
}

/**
 * The kind a tab is written down as.
 *
 * A tab that declares its persistence answers for itself. A tab written before the
 * record existed answers from what the old shell kept: a path means the disk owns
 * it, and a browser-picked name without one is a document whose Save can only write
 * a new file. The tab's *label* never decides: `notes.txt` in a tab the browser
 * filled is a picked file, and `Untitled-2` whose Save As landed is a workspace file.
 */
export function persistenceForTab(tab: {
  filePath?: string;
  persistence?: DocumentPersistence;
  browserPicked?: boolean;
}): DocumentPersistence {
  if (tab.persistence) return tab.persistence;
  if (tab.filePath) return "workspace-file";
  return tab.browserPicked ? "browser-file-readonly" : "scratch";
}
