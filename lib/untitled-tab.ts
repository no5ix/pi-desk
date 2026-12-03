/**
 * The tab bar's temp file (`Untitled-1`) and the folder-picking URLs.
 *
 * A temp file is a buffer with no path: the shell owns the tab, the viewer owns
 * the buffer, and `Cmd/S+S` writes it where the user points (VS Code's
 * behaviour, in the app's own native save panel). The numbering rules live here
 * so they are testable without rendering: the next index is **one past the
 * highest tab that exists**, so closing `Untitled-1` while `Untitled-2` is open
 * does not hand the same name to two tabs.
 */

/** The name's prefix, as the tab shows it. */
export const UNTITLED_PREFIX = "Untitled-";

/**
 * The syntax a new temp file opens in.
 *
 * A temp file has no path, so there is no extension to read a language from and
 * `languageForPath("")` answers `plaintext`. The buffer is opened to be **written**,
 * and what gets written into it is prose: notes, prompts, messages, lists. Markdown
 * is the mode that reads that well — headings, lists, fenced code and inline text all
 * colour — and it is the mode the header's Markdown commands (list continuation, the
 * table formatter, the outline) need a Markdown document to run in at all. Plaintext
 * left a fresh temp file with no colouring and a Markdown menu whose rows had nothing
 * to work on.
 *
 * This is an opening default, not a lock: the header's language menu writes the tab's
 * own `languageOverride`, and that wins from the first pick onwards, exactly as a
 * reader's pick replaces the extension's language for a named file.
 */
export const UNTITLED_DEFAULT_LANGUAGE = "markdown";
/** The tab id's prefix (`untitled:3`), kept out of the `file:<path>` namespace. */
export const UNTITLED_TAB_PREFIX = "untitled:";

export function untitledTabId(index: number): string {
  return `${UNTITLED_TAB_PREFIX}${index}`;
}

export function isUntitledTabId(id: string): boolean {
  return id.startsWith(UNTITLED_TAB_PREFIX);
}

function untitledIndexOfLabel(label: string): number | null {
  const match = /^Untitled-(\d+)$/.exec(label.trim());
  if (!match) return null;
  const index = Number.parseInt(match[1], 10);
  return Number.isFinite(index) && index > 0 ? index : null;
}

/**
 * The number inside a tab id (`untitled:3` → 3). This is the form the shell
 * counts: a tab's **label is translated** (`未命名-1` in Chinese), so counting
 * labels would number a second temp file `1` again and hand one name to two tabs.
 */
export function untitledIndexOfTabId(id: string): number | null {
  const match = /^untitled:(\d+)$/.exec(id);
  if (!match) return null;
  const index = Number.parseInt(match[1], 10);
  return Number.isFinite(index) && index > 0 ? index : null;
}

/**
 * The index the next temp file gets: one past the highest tab this shell has
 * open, never a name already in use. Callers pass **tab ids**; tab labels are
 * accepted too (the English form), for a caller that only has the label.
 */
export function nextUntitledIndex(existing: readonly string[]): number {
  let highest = 0;
  for (const entry of existing) {
    const index = untitledIndexOfTabId(entry) ?? untitledIndexOfLabel(entry);
    if (index !== null && index > highest) highest = index;
  }
  return highest + 1;
}

/**
 * The URL a browser tab opens at when a folder is adopted from a web session:
 * the project the file list should show, and the file list itself. `files=1` is
 * read once (lib/initial-navigation.ts) and leaves the URL, so the tab's own
 * reload restores the layout the user left.
 */
export function buildProjectTabUrl(cwd: string): string {
  const params = new URLSearchParams({ cwd, files: "1" });
  return `/?${params.toString()}`;
}

/**
 * The `?files=1` flag, removed. Returns the query string to write, an empty
 * string when nothing is left (the caller writes the bare path then, so the URL
 * keeps no dangling `?`), and the search unchanged when the flag was not there.
 */
export function stripFileListParam(search: string): string {
  const params = new URLSearchParams(search);
  if (!params.has("files")) return search;
  params.delete("files");
  const query = params.toString();
  return query ? `?${query}` : "";
}

/**
 * A browser's way out for a buffer it cannot write to a folder: a download of
 * the text. The desktop shell uses the native save panel instead
 * (`selectSavePathNative` + `/api/desktop/save`), which is the one that puts
 * the file where the user chose.
 */
export function saveTextThroughBrowser(fileName: string, text: string): void {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener noreferrer";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // The download takes the bytes with the click; revoking later would only
  // leak the object URL.
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
