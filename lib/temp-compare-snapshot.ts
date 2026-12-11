/**
 * The temp file's side of the comparison, from the browser.
 *
 * A temp file (`Untitled-2`) has no path, so the comparison — a pair of paths read
 * from disk — cannot name it. The press asks the server to write the buffer into the
 * app's own compare folder (`lib/temp-compare-store.ts`) and gets the snapshot's path
 * back; from there the workflow is the ordinary one: `Select for Compare` marks that
 * path, `Compare with X` opens it against the mark, and the pair's tab, label and diff
 * are built from the two paths.
 *
 * The name follows the **tab id**, never the label: a Chinese page names the tab
 * `未命名-2`, and the file on disk and the diff's caption want `untitled-2.md` —
 * the same rule the save window uses, shared through `suggestedSaveFileName`.
 */
import { errorMessage } from "./errors.ts";
import { suggestedSaveFileName } from "./save-untitled-file.ts";
import { UNTITLED_DEFAULT_LANGUAGE } from "./untitled-tab.ts";

/** The fields of a panel tab the snapshot's name is built from. */
export interface TempCompareTabLike {
  id: string;
  label: string;
  languageOverride?: string | null;
}

/**
 * The file name the snapshot is written under: `untitled-2.md` for `untitled:2`.
 *
 * The syntax is the one the buffer is **read in**, and a temp tab with no explicit pick
 * is Markdown (`UNTITLED_DEFAULT_LANGUAGE`) — the header colours it and the Markdown
 * commands work on it in that mode, so a snapshot named `.txt` would open the diff pane
 * reading Markdown prose as plaintext. The Save window keeps its own rule (a name the
 * app invents defaults to `.txt`); this name is not the reader's file, it is the
 * buffer's mirror, and it follows the editor.
 */
export function tempCompareSnapshotName(tab: TempCompareTabLike): string {
  return suggestedSaveFileName({ ...tab, languageOverride: tab.languageOverride ?? UNTITLED_DEFAULT_LANGUAGE });
}

export type TempCompareSnapshot =
  | { ok: true; path: string }
  | { ok: false; message: string };

/**
 * Write the buffer and answer with the path the comparison can read.
 *
 * A refusal is a sentence, never a thrown press: the row the reader pressed tells them
 * the pair did not open and why, and the mark stays where it was.
 */
export async function snapshotTempCompareDocument(
  tab: TempCompareTabLike,
  content: string,
): Promise<TempCompareSnapshot> {
  try {
    const response = await fetch("/api/files/compare-temp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: tempCompareSnapshotName(tab), content }),
    });
    const payload = (await response.json().catch(() => ({}))) as { path?: unknown; error?: unknown };
    if (!response.ok || typeof payload?.path !== "string" || !payload.path) {
      return {
        ok: false,
        message: typeof payload?.error === "string" ? payload.error : `HTTP ${response.status}`,
      };
    }
    return { ok: true, path: payload.path };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}
