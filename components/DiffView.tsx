"use client";

import { useMemo } from "react";
import {
  diffGapLabel,
  parseUnifiedPatch,
  type SplitDiffCell,
  type SplitDiffFile,
} from "@/lib/patch";
import { useI18n } from "@/hooks/useI18n";
import { useDiffViewMode, useEffectiveDiffViewMode, type DiffViewMode } from "@/hooks/useDiffViewMode";

/**
 * The app's one diff view: a unified patch in, painted lines out — in the
 * reader's chosen layout.
 *
 * It is exported because a commit's diff, one file's section of that patch, a
 * file's working-tree change, a session's own record of a file and a "Select
 * for Compare" pair are all the same thing to read. A second diff renderer is
 * what this prevents (pinned by `components/AppShell.git-panel.test.mjs`).
 *
 * The layout is not a local default. It is read from the app's one diff display
 * mode (`hooks/useDiffViewMode.ts`) on every render, so switching the setting
 * repaints every diff that is already open — the Git view, the file panel's Diff
 * tab, a comparison tab, a commit's diff — and not only the next one the user
 * opens. A renderer that seeded `useState` from the pref is the bug this fixes:
 * the file panel painted a unified column whatever the setting said, because it
 * never asked.
 */
export interface DiffViewProps {
  patch: string;
  /**
   * A view's explicit layout, for the rare surface that must not follow the
   * setting (a surface that has room for one column only). The effective setting
   * already clamps a phone to unified; pass this only when the surface itself
   * decides, and say why in a comment.
   */
  mode?: DiffViewMode;
  /** Name each file above its hunks. Default: split names the sides; unified names only multi-file patches. */
  showFileHeaders?: boolean;
}

type DiffLine =
  | { type: "unchanged" | "added" | "removed"; text: string; oldLineNo: number | null; newLineNo: number | null }
  | { type: "gap"; count: number | null };

type DiffTextLine = Exclude<DiffLine, { type: "gap" }>;

function diffLines(patch: string): DiffLine[] {
  const files = parseUnifiedPatch(patch);
  if (!files) return [];

  return files.flatMap((file) => file.rows.flatMap((row): DiffLine[] => {
    if (row.type === "hunk") return [];
    if (row.type === "gap") return [{ type: "gap", count: row.count }];
    if (row.left.type === "context" && row.right.type === "context") {
      return [{
        type: "unchanged",
        text: row.right.text,
        oldLineNo: row.left.lineNo,
        newLineNo: row.right.lineNo,
      }];
    }

    const lines: DiffLine[] = [];
    if (row.left.type === "removed") {
      lines.push({
        type: "removed",
        text: row.left.text,
        oldLineNo: row.left.lineNo,
        newLineNo: null,
      });
    }
    if (row.right.type === "added") {
      lines.push({
        type: "added",
        text: row.right.text,
        oldLineNo: null,
        newLineNo: row.right.lineNo,
      });
    }
    return lines;
  }));
}

export function DiffView({ patch, mode, showFileHeaders }: DiffViewProps) {
  const { t } = useI18n();
  const setting = useEffectiveDiffViewMode();
  const layout: DiffViewMode = mode ?? setting;
  const files = useMemo(() => parseUnifiedPatch(patch), [patch]);
  const hasChanges = useMemo(
    () => diffLines(patch).some((line) => line.type === "removed" || line.type === "added"),
    [patch],
  );

  if (!files || !hasChanges) {
    return <div className="file-diff-empty">{t("i18n.noChanges")}</div>;
  }

  // A split patch has two sides to name, so it says what each side is whenever
  // the patch carries paths. A unified patch names only its files, and only when
  // there is more than one — naming one file above its own diff is noise.
  const headers = showFileHeaders
    ?? (layout === "split" ? files.some((file) => file.newPath || file.oldPath) : files.length > 1);

  return layout === "split"
    ? <SplitPatchView files={files} showFileHeaders={headers} />
    : <UnifiedPatchView patch={patch} files={files} showFileHeaders={headers} />;
}

/**
 * One column: the patch as it is written, with 3 lines of context around each
 * change and the rest collapsed behind a gap row.
 */
function UnifiedPatchView({ patch, files, showFileHeaders }: { patch: string; files: SplitDiffFile[]; showFileHeaders: boolean }) {
  const { t } = useI18n();
  // The unified column reads the patch's own lines (with the patch's own context
  // lines); the split grid reads the parsed rows. Both come from the same patch
  // string and the same parser, so the two layouts cannot disagree about content.
  const segments = collapseContext(diffLines(patch));
  return (
    <div className="file-diff-view">
      {showFileHeaders ? files.map((file, fileIndex) => (
        <div className="file-diff-file-head" key={`head-${fileIndex}`} title={file.newPath || file.oldPath || ""}>
          {file.newPath || file.oldPath || ""}
        </div>
      )) : null}
      {segments.map((seg, si) => {
        if (seg.hidden) {
          const count = seg.count;
          return <div className="file-diff-gap" key={si}>{count === null ? "⋯" : diffGapLabel(count, t)}</div>;
        }
        return (
          <div key={si}>
            {seg.lines.map((line, li) => {
              /* Added and removed lines are states of the row, so their wash,
                 rail and sign ink live with the row's other rules in the
                 stylesheet — palette tokens, the same greens and reds the
                 editor's diff gutter uses. */
              const kind = line.type === "added" ? " is-added" : line.type === "removed" ? " is-removed" : "";
              const prefix = line.type === "added" ? "+" : line.type === "removed" ? "-" : " ";
              return (
                <div className={`file-diff-line${kind}`} key={li}>
                  <span className="file-diff-line-number">
                    {line.type === "removed" ? line.oldLineNo : line.newLineNo}
                  </span>
                  <span className="file-diff-line-prefix">{prefix}</span>
                  <span className="file-diff-line-content">{line.text || "\u00a0"}</span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Two columns: the old side on the left, the new side on the right, one row per
 * pair, so a change reads as one row moving rather than two lines stacked. An
 * empty cell marks the side with no line; gap rows and hunk headers span both.
 */
function SplitPatchView({ files, showFileHeaders }: { files: SplitDiffFile[]; showFileHeaders: boolean }) {
  const { t } = useI18n();
  return (
    <div className="file-diff-view file-diff-split">
      {files.map((file, fileIndex) => (
        <div className="file-diff-split-file" key={fileIndex}>
          {showFileHeaders && (
            <div className="file-diff-split-head">
              <span className="file-diff-split-head-side" title={file.oldPath || ""}>{file.oldPath || "\u2014"}</span>
              <span className="file-diff-split-head-side" title={file.newPath || ""}>{file.newPath || "\u2014"}</span>
            </div>
          )}
          {file.rows.map((row, rowIndex) => {
            if (row.type === "hunk") {
              return <div className="file-diff-split-hunk file-diff-split-span" key={rowIndex}>{row.text}</div>;
            }
            if (row.type === "gap") {
              const count = row.count;
              return (
                <div className="file-diff-gap file-diff-split-span" key={rowIndex}>
                  {count === null ? "⋯" : diffGapLabel(count, t)}
                </div>
              );
            }
            return (
              <div className="file-diff-split-row" key={rowIndex}>
                <SplitCell cell={row.left} side="left" />
                <SplitCell cell={row.right} side="right" />
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function SplitCell({ cell, side }: { cell: SplitDiffCell; side: "left" | "right" }) {
  const kind =
    cell.type === "added" ? " is-added"
      : cell.type === "removed" ? " is-removed"
        : cell.type === "empty" ? " is-empty"
          : "";
  return (
    <div className={`file-diff-split-cell${kind}${side === "left" ? " is-left" : " is-right"}`}>
      <span className="file-diff-split-cell-number">{cell.lineNo ?? ""}</span>
      <span className="file-diff-split-cell-content">{cell.text || "\u00a0"}</span>
    </div>
  );
}

// Render with context: show 3 lines around each change, collapse the rest.
const CONTEXT = 3;

function collapseContext(
  diff: DiffLine[],
): Array<{ hidden: true; count: number | null } | { hidden: false; lines: DiffTextLine[] }> {
  const changed = new Set(diff.flatMap((l, i) => (l.type === "removed" || l.type === "added" ? [i] : [])));
  const visible = new Set<number>();
  for (const ci of changed) {
    for (let j = Math.max(0, ci - CONTEXT); j <= Math.min(diff.length - 1, ci + CONTEXT); j++) {
      visible.add(j);
    }
  }

  const segments: Array<{ hidden: true; count: number | null } | { hidden: false; lines: DiffTextLine[] }> = [];
  let i = 0;
  while (i < diff.length) {
    const line = diff[i];
    if (line.type === "gap") {
      // Between two hunks: lines the patch itself left out.
      segments.push({ hidden: true, count: line.count });
      i++;
      continue;
    }
    if (visible.has(i)) {
      const block: DiffTextLine[] = [];
      while (i < diff.length && visible.has(i) && diff[i].type !== "gap") {
        block.push(diff[i] as DiffTextLine);
        i++;
      }
      segments.push({ hidden: false, lines: block });
    } else {
      let count = 0;
      while (i < diff.length && !visible.has(i) && diff[i].type !== "gap") {
        count++;
        i++;
      }
      segments.push({ hidden: true, count });
    }
  }
  return segments;
}

/**
 * The `Split` / `Unified` control a diff view carries in its own toolbar.
 *
 * It writes the app's one setting, and that is the point: the switch in the file
 * panel's Diff toolbar is the same control as the row in Settings, so switching
 * it here repaints the chat's patch cards and the Git view's diffs too. A
 * per-tab layout would be a second source of truth, and the reader would find
 * two tabs of the same patch disagreeing.
 */
export function DiffLayoutSwitch() {
  const { t } = useI18n();
  const { setMode } = useDiffViewMode();
  // A phone reads one column, so the switch shows that state rather than the
  // stored one: a control that reads `Split` while the pane shows one column
  // looks broken.
  const mode = useEffectiveDiffViewMode();
  return (
    <div className="file-viewer-mode-switch diff-layout-switch" role="group" aria-label={t("appSettings.diffViewMode")}>
      {(["split", "unified"] as const).map((option) => (
        <button
          key={option}
          type="button"
          className="file-viewer-mode-button"
          aria-pressed={mode === option}
          title={t(option === "split" ? "files.diffLayoutSplitHint" : "files.diffLayoutUnifiedHint")}
          onClick={() => setMode(option)}
        >
          {t(option === "split" ? "appSettings.diffViewModeSplit" : "appSettings.diffViewModeUnified")}
        </button>
      ))}
    </div>
  );
}
