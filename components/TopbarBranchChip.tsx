"use client";

import { useCallback } from "react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { BranchIcon } from "./GitIcons";
import { TopbarTip, TopbarTipCopyRow, TopbarTipRow, useTopbarTip } from "./TopbarTip";

/**
 * The conversation header's branch, and the tip that explains it.
 *
 * The branch name is the shortest thing in the header and the only one the user cannot
 * read anywhere else, so it is the label worth touching. It used to carry a native
 * `title`: Safari showed the raw i18n key (the key was missing), and on a phone a
 * native tooltip never opens, so the full name was unreachable exactly where the name
 * is cut in half. This is a real control: hover or focus on desktop, tap on a phone,
 * and the app's tip shows the whole name — wrapped, never ellipsized, because the tip
 * is the only place the complete name exists. The folder is not repeated here: the
 * project label in front of it carries it, as its own tip.
 *
 * **A click puts the name on the clipboard, a tap exactly as much as a pointer.** A branch name
 * is typed elsewhere — `git switch`, a PR's base, a message to a colleague — and it is the label
 * the row cuts first, so it was the worst thing in the header to transcribe by hand. The chip that
 * shows it now hands it over, and its tip says `Click to copy`, then `Copied`. The name, never a
 * `refs/heads/` form and never the folder: the project chip in front of it copies the folder.
 * The phone used to be the exception — its tap opened the tip and copied nothing, which reached
 * the user as "I click the branch name on my phone and nothing happens" — so the tap is now the
 * same control: it pins the tip open and copies, and the tip answers `Copied`.
 */
export function TopbarBranchChip({
  branch,
  projectRoot,
  isWorktree,
}: {
  branch: string;
  projectRoot: string;
  isWorktree: boolean;
}) {
  const { t } = useI18n();
  const copyBranch = useCallback(async () => {
    if (!branch) return false;
    try {
      await copyText(branch);
    } catch {
      return false;
    }
  }, [branch]);
  const { tipId, pop, pos, tipRef, copied, triggerProps } = useTopbarTip<HTMLButtonElement>({
    activate: copyBranch,
  });
  return (
    <span className="app-topbar-branch app-topbar-branch--chip">
      <button
        {...triggerProps}
        className="app-topbar-branch-hit"
        aria-label={t(isWorktree ? "chat.gitWorktreeBranchTitle" : "chat.gitBranchTitle", {
          gitBranch: branch,
          projectRoot,
        })}
      >
        {/* The branch glyph, on every branch, in a checkout and in a linked folder
            alike. The header used to swap in the worktree glyph when the folder was
            the worktree this branch owns, and a row of `[folder] pi-desk [worktree]
            wt/x` read as two claims about one name — the project chip in front of it
            already says which folder this session works in, and says it with its own
            tip. What sits in front of a branch name is "this is a branch", and the
            branch glyph is the shape the sidebar, the composer's chip and the branch
            menu all use for that. The folder fact stays in the words: the tip and the
            aria-label say *Worktree branch* when it is one. */}
        <BranchIcon />
        <span>{branch}</span>
      </button>
      {pop.mounted ? (
        <TopbarTip tipId={tipId} pos={pos} tipRef={tipRef} closing={pop.closing}>
          <TopbarTipRow
            label={t(isWorktree ? "chat.branchTipWorktreeLabel" : "chat.branchTipBranchLabel")}
            value={branch}
          />
          <TopbarTipCopyRow copied={copied} showHint />
        </TopbarTip>
      ) : null}
    </span>
  );
}
