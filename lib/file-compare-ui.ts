/**
 * The "Select for Compare" / "Compare with X" workflow, as decisions a test can
 * make.
 *
 * The workflow is two presses on two rows, in the order the reader meets them:
 * mark one file as the baseline, then ask another file to compare against it.
 * Everything about that is small, and every part of it has been got wrong at
 * least once: the second press opening the file as a plain editor instead of the
 * comparison, the baseline surviving a delete as a phantom, two rows comparing a
 * file with itself, the pair's order flipping with the tab's id. So the choices
 * live here, and the views call them.
 *
 * The baseline is one piece of state, held by the shell (`components/AppShell.tsx`)
 * and read by the file tree and the tab bar's menus: a baseline owned by the file
 * tree would be invisible to the tab bar, and the two surfaces would disagree
 * about what "Compare with X" means.
 */

/** Where the pair goes: the baseline is the left side, the invocation is the right. */
export type CompareAction =
  /** Nothing marked yet: this press marks the file as the baseline. */
  | { kind: "select"; path: string }
  /** A baseline is marked: open the comparison, baseline on the left. */
  | { kind: "compare"; left: string; right: string }
  /** The press landed on the marked row itself: it clears the mark. */
  | { kind: "clear"; path: string }
  /** The mark points at a file that is gone; this press starts over on it. */
  | { kind: "stale"; path: string };

/**
 * The "Select for Compare" row on `target`.
 *
 * Pressing it on the file that is already marked clears the mark: VS Code leaves
 * the selection in place, and a user who wants it gone has no way to say so, so
 * this app's row says "marked" and clears on the press.
 */
export function compareSelectAction(baseline: string | null, target: string): CompareAction {
  return isMarkedAs(baseline, target) ? { kind: "clear", path: target } : { kind: "select", path: target };
}

/**
 * The "Compare with X" row on `target`: the marked baseline on the left, the
 * row that was pressed on the right.
 *
 * `null` is the answer for a press that can do nothing — nothing is marked, and
 * the press landed on the marked file itself (a file compared with itself is a
 * pane of two identical columns). A menu draws that row disabled and says what
 * the missing press is; a handler does nothing on `null`.
 */
export function compareWithBaselineAction(baseline: string | null, target: string): CompareAction | null {
  const marked = baseline?.trim();
  if (!marked) return null;
  if (normalizePath(marked) === normalizePath(target)) return null;
  return { kind: "compare", left: marked, right: target };
}

/**
 * What ONE row carrying both presses means, given the marked baseline: the
 * comparison when there is a baseline to compare against, the mark otherwise.
 *
 * The menus draw the two presses as two rows (`compareSelectAction` and
 * `compareWithBaselineAction`), which is the shape VS Code's file explorer uses
 * and the shape that answers "right-click a file and compare it with the one I
 * marked" in one press. This is the collapsed form of the same pair, kept for a
 * surface with room for a single row, and it agrees with the pair by construction.
 */
export function compareActionFor(baseline: string | null, target: string): CompareAction {
  return compareWithBaselineAction(baseline, target) ?? compareSelectAction(baseline, target);
}

/** Is the marked baseline this very file? The two spellings of one path count as one. */
function isMarkedAs(baseline: string | null, target: string): boolean {
  const marked = baseline?.trim();
  return Boolean(marked) && normalizePath(marked as string) === normalizePath(target);
}

/**
 * The comparison's tab id, so the same pair lands in the same tab.
 *
 * The pair is canonical (the two paths in a fixed order), because `a ↔ b` and
 * `b ↔ a` are the same two files: `isSameComparePair` below says so in words, and
 * the shell built its ids inline and order-sensitively, so marking B and
 * comparing it with A opened a **second** tab on the same pair — two viewers, each
 * reading both files, each holding both sides and a patch. One id, one tab, one
 * fetch.
 */
export function compareTabId(left: string, right: string): string {
  const a = normalizePath(left);
  const b = normalizePath(right);
  const [first, second] = a <= b ? [a, b] : [b, a];
  return `compare:${first}:${second}`;
}

/** Is this tab a comparison? The shell asks, because a comparison tab is not a file tab. */
export function isCompareTabId(tabId: string): boolean {
  return tabId.startsWith("compare:");
}

/**
 * A tab's label for a pair: the two names with the arrow between them, because a
 * tab labelled with one of the two files reads as that file's editor. Names, not
 * paths: the path is the tooltip, and the tab strip is 200 pixels wide.
 */
export function compareTabLabel(left: string, right: string): string {
  return `${fileNameOf(left)} \u2194 ${fileNameOf(right)}`;
}

/** Both sides in full, for a tooltip and for the pane's own caption. */
export function comparePathsLabel(left: string, right: string): string {
  return `${left} \u2194 ${right}`;
}

/**
 * The baseline after a file moved.
 *
 * A rename takes the mark with the file — the reader marked that document, not
 * that string — and a delete drops it, because the mark points at bytes that are
 * gone and a comparison of a ghost is a tab that says "the file is not on disk".
 */
export function compareSourceAfterMove(baseline: string | null, from: string, to: string): string | null {
  if (!baseline) return null;
  return normalizePath(baseline) === normalizePath(from) ? to : baseline;
}

export function compareSourceAfterDelete(baseline: string | null, deleted: string): string | null {
  if (!baseline) return null;
  return normalizePath(baseline) === normalizePath(deleted) ? null : baseline;
}

/** The baseline after a folder moved, taking its marked child along. */
export function compareSourceAfterPrefixRename(baseline: string | null, fromDir: string, toDir: string): string | null {
  if (!baseline) return null;
  const base = normalizePath(baseline);
  const from = normalizePath(fromDir);
  if (!isInside(base, from)) return baseline;
  return `${normalizePath(toDir)}${base.slice(from.length)}`;
}

/**
 * Is this the pair the tab already shows? Order matters: `a ↔ b` and `b ↔ a` are
 * the same two files, and VS Code reuses the tab; the patch flips, the tab id
 * does not, and one tab would hold two comparisons.
 */
export function isSameComparePair(left: string, right: string, otherLeft: string, otherRight: string): boolean {
  const a = normalizePath(left);
  const b = normalizePath(right);
  const c = normalizePath(otherLeft);
  const d = normalizePath(otherRight);
  return (a === c && b === d) || (a === d && b === c);
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function isInside(candidate: string, directory: string): boolean {
  return candidate === directory || candidate.startsWith(`${directory}/`);
}

function fileNameOf(path: string): string {
  const parts = normalizePath(path).split("/");
  return parts[parts.length - 1] || path;
}
