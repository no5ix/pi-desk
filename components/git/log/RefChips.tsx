"use client";

import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { TopbarTip, useTopbarTip } from "../../TopbarTip";
import { GitTagIcon } from "../git-ui";
import { chipMatchesRef, refChips, refTipRows, type CommitRef } from "./ref-chips";

/**
 * The chips on a commit row, and the tip a hover opens over them.
 *
 * A chip is a summary: `origin & feat/x`, one pair, cut to the column's width by
 * CSS. That cut is where the reading stops — the branch in the picture was
 * `origin & test-merge/test-merge-pi-desk-main`, and the row showed
 * `origin & test-merge/test-merge-pi-desk-ma` with the end of the name gone and no
 * way to see it. A checkpoint can carry four, five, ten refs, and the row has room
 * for one chip.
 *
 * So hovering the chips opens the app's own tip (the header's surface,
 * `components/TopbarTip.tsx`) with the checkpoint read whole: every ref git put on
 * this commit, in full, each named by what it is. It is not a native `title`: a
 * native tooltip never opens on a phone, is slow on the desktop, and cannot lay out
 * a list.
 *
 * The tip is portalled to `document.body`. The commit rows are virtualised and
 * each row carries a `transform`, and a transformed ancestor is the containing
 * block of a `position: fixed` descendant — portalled, the tip's viewport
 * coordinates mean what they say.
 *
 * The chips stay what they are: the row's own click selects the commit, the row's
 * ⋮ opens its menu, and a tip that swallowed either would be worse than no tip.
 */
export function CommitRefChips({
  refs,
  className,
  highlight,
  currentBranch,
}: {
  refs: CommitRef[];
  /** The row's own refs slot (`git-log-refs`), which owns the chips' width. */
  className?: string;
  /** The ref `Locate` jumped to: its chip wears the mark, so the row says *which*
   *  of its refs the jump was about. */
  highlight?: string | null;
  /** The checked-out branch: its chip wears bolder ink and a 2px border, so the
   *  row says *where HEAD stands* without the reader reading the `HEAD` chip. */
  currentBranch?: string | null;
}) {
  const { t } = useI18n();
  const { tipId, pop, pos, tipRef, hoverProps } = useTopbarTip<HTMLSpanElement>();
  const chips = refChips(refs);
  const rows = refTipRows(refs);
  const kindLabel = {
    HEAD: t("git.refTipHead"),
    local: t("git.refTipLocal"),
    remote: t("git.refTipRemote"),
    tag: t("git.refTipTag"),
  } as const;
  return (
    <>
      <span className={className} {...hoverProps}>
        {chips.map((chip) => (
          <span
            key={chip.key}
            className={`git-ref-chip ${chip.className}${highlight && chipMatchesRef(chip, highlight) ? " is-located" : ""}${currentBranch && chipMatchesRef(chip, currentBranch) ? " is-current" : ""}`}
          >
            {chip.icon === "tag" ? (
              <span className="git-ref-chip-icon">
                <GitTagIcon />
              </span>
            ) : null}
            {chip.label}
          </span>
        ))}
      </span>
      {pop.mounted && rows.length > 0
        ? createPortal(
          <TopbarTip tipId={tipId} pos={pos} tipRef={tipRef} closing={pop.closing}>
            <span className="git-ref-tip-head">{t("git.refTipTitle", { count: rows.length })}</span>
            {rows.map((row) => (
              <span key={row.key} className="git-ref-tip-row">
                <span className="app-topbar-tip-label">{kindLabel[row.kind]}</span>
                <span className="app-topbar-tip-value">{row.name}</span>
              </span>
            ))}
          </TopbarTip>,
          document.body,
        )
        : null}
    </>
  );
}
