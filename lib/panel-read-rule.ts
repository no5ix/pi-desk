/**
 * When a view that stays mounted is allowed to read.
 *
 * The report this answers: opening the right sidebar's Git view, or its file list, read
 * the whole thing from disk every single time, and the view was empty for a moment on
 * every open. Both are now kept mounted, so the picture the reader left is the picture
 * they come back to. That is only honest if a read still happens when something actually
 * asked for one, so a kept-mounted view tells two kinds of effect run apart:
 *
 *  - **a request** — the folder changed (a session of another project on the left
 *    sidebar), a switch that changes what the answer holds, the reader's own refresh
 *    button, an explicit reload. The signature differs from the last read: read.
 *  - **a look** — the view was hidden and is shown again, a tab moved back to it, the
 *    app re-rendered. The signature is the one already answered: keep what is on screen.
 *
 * A hidden view reads nothing at all; that is the caller's `active` guard, not this
 * function's business. The same rule lives in the Git panel's transport
 * (`components/git/git-api.ts`, `useGitQuery`), which has a React hook's shape and so
 * carries its own signature; this is the plain-data half, for the views that read
 * through their own effects.
 */

/** The separator between the signature's parts: a path, so no printable character is safe. */
const PART = "\u0000";

export interface PanelReadKey {
  /** The folder the read answers for. A new one is always a read. */
  cwd: string;
  /** What the answer is shaped by: a switch that changes the listing's contents, a
   *  filter. Part of the request, so flipping it is a new request. */
  variant?: string;
  /** The reader's refresh bumps: a panel's refresh button, a finished operation that
   *  moved the data. Every bump is a new request. */
  token?: string | number;
}

/** One signature per read request. `null` means "nothing has been read in this mount". */
export function panelReadSignature(asked: PanelReadKey): string {
  return `${asked.cwd}${PART}${asked.variant ?? ""}${PART}${asked.token ?? ""}`;
}

/** Has this request been answered already? A view shown again is not a request. */
export function needsPanelRead(last: string | null, asked: PanelReadKey): boolean {
  return last !== panelReadSignature(asked);
}

/**
 * Does this request belong to a different folder than the one on screen? A folder switch
 * is not just a read: the view's own state (which folders were opened, what was
 * highlighted) belongs to the folder it was made in.
 */
export function panelReadFolderChanged(last: string | null, cwd: string): boolean {
  return last === null || last.split(PART)[0] !== cwd;
}
