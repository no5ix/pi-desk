"use client";

import { useCallback } from "react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { ProjectFolderIcon, WorktreeIcon } from "./GitIcons";
import { TopbarTip, TopbarTipCopyRow, TopbarTipRow, useTopbarTip } from "./TopbarTip";

/**
 * The conversation header's project, and the tip that names its folder.
 *
 * The label is a short name in a narrow row, and the path it stands for is long, on a
 * phone almost always longer than the screen. Nothing in the header said where the
 * session works — the branch's tip did, and the project's own label stayed a plain
 * word. So it is a control like the branch chip: hover, focus or a tap, and the app's
 * tip shows `Path` over the full path, wrapped so the whole path reads complete.
 *
 * A linked worktree is not a new project: the label names the repository it belongs to
 * (`tab-to-find`, not the worktree's folder) and the checkout glyph in front of it says
 * this folder is one of its checkouts — the branch chip beside it carries the branch.
 *
 * The glyph is asked of the folder, and of nothing else: a linked worktree wears the
 * checkout glyph, the main checkout and a plain folder wear the project folder. It used to
 * ask a second question — is this folder the worktree the app made for the branch we are
 * on (`lib/worktree-folder.ts`)? — so that a worktree folder switched to an ordinary
 * branch read as a plain folder. The person working in `auto-toc-worktrees/main-bak3-test-wt`
 * on `main-bak` read that as a lie: the folder is a worktree, and the glyph is where they
 * check which folder a prompt runs in.
 *
 * **One control, on a phone exactly as on a desktop.** This chip used to change shape on a
 * phone: given the app's projects, its tip turned into the sidebar's whole project list —
 * a screen-tall column of folders the tap did not ask for, opened by the label that reads
 * `p` in a 390px row (the row cuts it, and the tip is where its name is finished). The
 * report was "I click the branch and a menu pops out": the chip beside the branch is the
 * one the row squeezes to one letter, and its popup is a list of folders that reads as
 * branches. A phone now gets the control a desktop gets — the same tap, the same `Path`
 * tip, the same size — and switches projects where projects are switched: the sidebar the
 * header's own first button opens. Space decides how much of a label shows; it never
 * decides which control is there, and neither does the device.
 *
 * **A click puts the folder on the clipboard, a tap exactly as much as a pointer.** The path the
 * label stands for is the thing asked for outside the app — a `cd`, a paste into a terminal, a
 * path in a bug report — and copying it used to mean opening the Git panel and finding the row. So
 * the control that already shows the path hands it over, and the tip that names it says `Click to
 * copy` and then `Copied`: one gesture, one answer, no toast over the conversation. The phone was
 * left out of that ("a finger's tap is the way into the tip"), and the reader tapping the project
 * label on a phone reported plain nothing happening, so the tap is now the desktop's gesture: it
 * pins the tip open, copies the path, and the tip says `Copied`. Enter on a focused chip copies too.
 */
export function TopbarProjectChip({
  name,
  path,
  isWorktree = false,
}: {
  name: string;
  path: string;
  /** The folder the session works in is a linked worktree checkout. The glyph is asked of
   *  the folder alone: see the note above. */
  isWorktree?: boolean;
}) {
  const { t } = useI18n();
  const copyPath = useCallback(async () => {
    if (!path) return false;
    try {
      await copyText(path);
    } catch {
      // The clipboard refused (no permission, no focus, no API): the tip says nothing rather
      // than claiming a copy that did not happen.
      return false;
    }
  }, [path]);
  const { tipId, pop, pos, tipRef, copied, triggerProps } = useTopbarTip<HTMLButtonElement>({
    activate: copyPath,
  });
  return (
    <small className="app-topbar-project app-topbar-project--chip">
      {/* A control, not a label: the name is short, the path it stands for is longer than
          a phone, and nothing else in the header says where the session works. */}
      <button
        {...triggerProps}
        className="app-topbar-project-hit"
        aria-label={t("chat.projectTipTitle", { projectRoot: path })}
      >
        {/* The sidebar's project folder (SessionSidebar's row glyph), so the header and
            the project tree read as the same object; the checkout glyph goes in front of
            the project's name in a linked worktree, whatever branch that folder carries.
            The box is the row's type size (11px) — the header's row rule (`1em` in
            app/native-theme.css) sizes it the same way, and the prop keeps the stroke's
            math honest at that box. */}
        {isWorktree ? <WorktreeIcon size={11} /> : <ProjectFolderIcon size={11} />}
        <span>{name}</span>
      </button>
      {pop.mounted && path ? (
        <TopbarTip tipId={tipId} pos={pos} tipRef={tipRef} closing={pop.closing}>
          <TopbarTipRow label={t("chat.projectTipPathLabel")} value={path} />
          <TopbarTipCopyRow copied={copied} showHint />
        </TopbarTip>
      ) : null}
    </small>
  );
}
