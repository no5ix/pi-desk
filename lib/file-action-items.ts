/**
 * The rows one file on disk is offered, in one order, built here once.
 *
 * Two surfaces ask for this list: the file list's row menu
 * (`components/FileExplorer.tsx`) and the right panel's file-tab menu
 * (`components/AppShell.tsx`). A tab is a file the panel is showing, so
 * right-clicking the tab has to answer with the same rows as right-clicking the
 * file — the first version of the tab menu carried only the panel's tab actions
 * (Split Right, Select for Compare, Close, Close Others), and the reader who
 * right-clicked the tab they were reading found no Reveal, no Copy Path, no
 * Rename, no Delete, no Git rows, and had to go find the file in the tree.
 *
 * The builder is pure: the caller owns the fetches, the dialogs and the notices,
 * and hands in one callback per row.
 *   - `undefined` (omitted) means this surface has nothing of that kind to offer
 *     (a folder has no Download, an unsaved buffer has no Delete), so the row is
 *     left out entirely.
 *   - `disabled: true` keeps the row and says so, which is the file list's rule
 *     for "Show File Git History" and "mention" when no handler is wired.
 *
 * Row ids, labels, order and separators are the file list's — the menu in the
 * tree is the reference, and both callers are expected to look identical.
 */

export interface FileActionRow {
  onSelect: () => void;
  /** The row stays and reads as unavailable: the gesture exists, this surface cannot answer it. */
  disabled?: boolean;
  /** Monospace text at the row's right edge (the comparison's "marked", a count). */
  hint?: string;
  /** The words a one-line label cannot carry, shown on hover. */
  title?: string;
}

export interface FileActionItem {
  id: string;
  label: string;
  hint?: string;
  title?: string;
  /** A row that takes something away: it wears the danger ink in both menus. */
  danger?: boolean;
  separator?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
}

export interface FileActionOptions {
  /** Rows before the reveal: the tree's "new file / new folder / paste" pair. */
  beforeReveal?: readonly FileActionItem[];
  /** "Reveal in Finder" / "Reveal in Explorer" / "Reveal in Files" — the label follows the platform, so the caller passes it. */
  reveal?: FileActionRow & { label: string };
  /** Rows between the reveal and the copy pair: the tree's folder-only actions. */
  afterReveal?: readonly FileActionItem[];
  /** "Select for Compare": marks this file as the baseline the next "Compare with" answers against. Pressed on the marked file, it clears the mark. */
  compareSelect?: FileActionRow & { label: string };
  /** "Compare with X" / "Compare with Selected": opens the marked baseline against this file. A menu that has nothing marked draws it disabled, with the `title` naming the missing press. */
  compareWith?: FileActionRow & { label: string };
  copyPath?: FileActionRow;
  copyRelativePath?: FileActionRow;
  /** A folder's label is "Rename…" (its own inline editor); a file's is "Rename". */
  rename?: FileActionRow & { label?: string };
  remove?: FileActionRow;
  history?: FileActionRow;
  blame?: FileActionRow;
  mention?: FileActionRow;
  download?: FileActionRow;
}

export type FileActionTranslate = (key: string, params?: Record<string, string | number>) => string;

/**
 * One file's menu. `t` is the caller's translator, so the labels come from the
 * app's own locale tables and this module stays free of React and of the DOM.
 */
export function buildFileActionItems(t: FileActionTranslate, options: FileActionOptions): FileActionItem[] {
  const items: FileActionItem[] = [];
  const {
    beforeReveal, reveal, afterReveal, compareSelect, compareWith, copyPath, copyRelativePath,
    rename, remove, history, blame, mention, download,
  } = options;

  if (beforeReveal?.length) items.push(...beforeReveal);
  if (reveal) {
    items.push({
      id: "reveal",
      label: reveal.label,
      title: reveal.title,
      disabled: reveal.disabled,
      onSelect: reveal.onSelect,
    });
  }
  if (afterReveal?.length) items.push(...afterReveal);
  // The two comparison presses are two rows, in the order they are used: mark the
  // baseline, then open the pair. One row whose label flips between the two reads
  // as a single choice, and the reader who has a file marked cannot see that the
  // row beside it is the comparison they came for.
  if (compareSelect) {
    items.push({
      id: "compareSelect",
      label: compareSelect.label,
      hint: compareSelect.hint,
      title: compareSelect.title,
      disabled: compareSelect.disabled,
      onSelect: compareSelect.onSelect,
    });
  }
  if (compareWith) {
    items.push({
      id: "compareWith",
      label: compareWith.label,
      hint: compareWith.hint,
      title: compareWith.title,
      disabled: compareWith.disabled,
      onSelect: compareWith.onSelect,
    });
  }
  if (copyPath) {
    items.push({ id: "copyPath", label: t("fileMenu.copyPath"), onSelect: copyPath.onSelect });
  }
  if (copyRelativePath) {
    items.push({ id: "copyRelative", label: t("files.copyRelativePath"), onSelect: copyRelativePath.onSelect });
  }

  const destructive: FileActionItem[] = [];
  if (rename) {
    destructive.push({
      id: "rename",
      label: rename.label ?? t("files.rename"),
      disabled: rename.disabled,
      onSelect: rename.onSelect,
    });
  }
  if (remove) {
    destructive.push({
      id: "delete",
      label: t("files.delete"),
      danger: true,
      disabled: remove.disabled,
      onSelect: remove.onSelect,
    });
  }

  const gitRows: FileActionItem[] = [];
  if (history) {
    gitRows.push({
      id: "history",
      label: t("files.showGitHistory"),
      disabled: history.disabled,
      onSelect: history.onSelect,
    });
  }
  if (blame) {
    gitRows.push({
      id: "blame",
      label: t("files.gitBlame"),
      title: blame.title,
      disabled: blame.disabled,
      onSelect: blame.onSelect,
    });
  }
  if (mention) {
    gitRows.push({ id: "mention", label: t("files.mention"), disabled: mention.disabled, onSelect: mention.onSelect });
  }
  if (download) {
    gitRows.push({ id: "download", label: t("files.download"), onSelect: download.onSelect });
  }

  // A separator is pushed only when it separates: a menu that opens with one, or
  // closes with one, is a stray line in the box.
  if (destructive.length && items.length) items.push({ id: "separator-1", label: "", separator: true });
  items.push(...destructive);
  if (gitRows.length && items.length) items.push({ id: "separator-2", label: "", separator: true });
  items.push(...gitRows);

  return items;
}
