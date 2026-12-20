/**
 * What to do with git's answer to the branch menu's
 * **AI Rebase the current branch onto it** and **AI Checkout and rebase onto the
 * current branch**.
 *
 * One plan for both rows, because the answers are the same four and the sentences
 * are written in the same shape — "rebased {the branch that moved} onto {the base}"
 * — and the only difference is which side of that pair the row moved. The pair's
 * extra fact is *where* it ran: a branch checked out in a linked worktree is
 * rebased in that worktree, so `cwd` is the folder the session opens in and
 * `outcome.inLinkedWorktree` says to name it. That is the whole reason the plan
 * takes a checkout at all: a session opened in the folder the rebase is not in
 * would be handed a sequence its own checkout cannot see.
 *
 * The shape is `lib/ai-merge.ts`'s, because the two menu items ask the same
 * question of a different git command: run git first, and when git cannot finish
 * the job alone, hand the half-finished state to a reader. This is the seam
 * between the Git panel (which runs git and knows nothing about sessions) and the
 * shell (which starts sessions and knows nothing about git), kept pure so every
 * outcome is testable without a repository, a browser, or a model.
 *
 * - git finished (the commits replayed cleanly, or the branch was already based on
 *   the target) → a notice, no session, and the clean branch pushed to its own
 *   upstream.
 * - git stopped on conflicts and left the checkout **mid-rebase** → a session in
 *   the same project, prompted with the conflicted paths and the rules it must
 *   finish the rebase by: resolve both sides, verify, `git rebase --continue`,
 *   repeat to the end of the sequence.
 * - git refused (or the pre-flight refused) → git's/the app's own words, no
 *   session, because there is no rebase in progress to finish and nothing was
 *   touched.
 *
 * The one real difference from a merge is the push. Both rows publish a clean
 * rebase to the branch's own upstream, and the command does it **before**
 * answering — a plain push, never a force push: the Git safety policy blocks the
 * force and the app never overwrites history the remote still holds. A push git
 * refused (the classic non-fast-forward over the pre-rebase history) rides back on
 * the outcome as `pushError`, and a branch with no upstream stays local. This plan
 * carries no `push` field of its own; the notice says which of the three the
 * reader is looking at: pushed, local, or refused.
 *
 * The verification level is not a menu choice here (the row is one item, not
 * three), so it is fixed to the repository's **L2 Significant** — the level
 * `docs/merge-verification.md` gives work that touched more than one file and
 * whose full diff must be read, which is what a rebased branch is. It travels in
 * the prompt and the notice, so what the reader is told to check is on screen when
 * the session is started.
 */
import { AI_MERGE_LEVEL_KEYS, formatConflictList, type AiMergeRiskLevel } from "./ai-merge";
import type { AgentRebaseOutcome } from "./git/types";
import type { Translate } from "./i18n/types";

/** The shapes of git's answer, in the app's words. */
export type AiRebasePlanKind = "rebased" | "upToDate" | "conflicts" | "failed";

/**
 * The level a conflicted rebase is verified at, and the key set it is said with.
 * Shared with `AI Merge` on purpose: the repository has one list of verification
 * levels (`docs/merge-verification.md`), and a rebase that conflicts is verified
 * the same way a significant merge is — so the words come from the same place and
 * cannot drift.
 */
export const AI_REBASE_LEVEL: AiMergeRiskLevel = "significant";
export const AI_REBASE_LEVEL_KEYS = AI_MERGE_LEVEL_KEYS[AI_REBASE_LEVEL];

export type AiRebasePlan = {
  kind: AiRebasePlanKind;
  /** The level a conflicted rebase's reader works at, echoed for notices and tests. */
  level: AiMergeRiskLevel;
  /** The notice the shell shows. */
  notice: { kind: "success" | "info" | "warning"; key: string; params: Record<string, string | number> };
  /** The session to start, when one is needed. */
  session: { cwd: string; prompt: string } | null;
};

/**
 * git's own sentence for a rebase that had nothing to replay; its exit code is 0.
 * `git rebase` says "Current branch `x` is up to date." — the branch is already
 * based on the target, which is news, not a rebase that rewrote commits.
 */
export function isRebaseUpToDate(message: string): boolean {
  return /up to date/i.test(message);
}

/**
 * The conflicted paths, as the prompt's list, come from `AI Merge`'s
 * `formatConflictList`: an empty list still points the reader at `git status`,
 * because a rename/delete conflict leaves `git diff --diff-filter=U` with paths
 * that are not both sides of a file.
 */

export function planAiRebase(args: {
  outcome: AgentRebaseOutcome;
  /** The name the row showed: `feature/x`, or `origin/feature` for a remote row. */
  displayRef: string;
  /**
   * The checkout the rebase belongs to — **the folder the session opens in**. For
   * `AI Checkout and rebase onto the current branch` that is the linked worktree
   * holding the branch, not the checkout the row was pressed in
   * (`outcome.cwd`, which the caller resolves); a session opened in the folder the
   * rebase is *not* in would be told to finish a sequence it cannot see.
   */
  cwd: string;
  t: Translate;
}): AiRebasePlan {
  const { outcome, displayRef, cwd, t } = args;
  const current = outcome.currentBranch ?? "HEAD";
  const count = outcome.conflicts.length;
  const levelName = t(AI_REBASE_LEVEL_KEYS.short);
  // The worktree the rebase is standing in, in the folder's own name. `AI Checkout
  // and rebase` runs in the checkout that holds the branch, and that checkout's
  // rebase state lives under `.git/worktrees/<name>/` — so the notice, and the
  // prompt, say the folder, and the reader is not left looking for a rebase in the
  // project's own checkout.
  const folder = outcome.inLinkedWorktree ? folderName(cwd) : null;

  if (outcome.status === "failed") {
    // A pre-flight refusal already carries the app's sentence (a merge, rebase or
    // cherry-pick in progress, a detached HEAD, uncommitted changes, a ref that is
    // gone), so the plan puts it in `{message}` rather than paraphrasing it into
    // vagueness. Without a message the notice is the shorter sentence, not this key
    // with `{message}` left in it.
    const reason = outcome.message.trim();
    return {
      kind: "failed",
      level: AI_REBASE_LEVEL,
      notice: reason
        ? {
            kind: "warning",
            key: "git.aiRebaseFailed",
            params: { branch: displayRef, current, message: reason },
          }
        : { kind: "warning", key: "git.aiRebaseFailedNoReason", params: { branch: displayRef, current } },
      session: null,
    };
  }

  if (outcome.status === "rebased") {
    if (isRebaseUpToDate(outcome.message)) {
      return {
        kind: "upToDate",
        level: AI_REBASE_LEVEL,
        notice: { kind: "info", key: "git.aiRebaseUpToDate", params: { branch: displayRef, current } },
        session: null,
      };
    }
    // git replayed the commits, and the command already published them to the
    // branch's own upstream with a plain push (never a force push) before
    // answering. A push git refused — the non-fast-forward over the history the
    // remote still holds — is the news the reader acts on, so it is said as a
    // warning, not folded into the success. Without an upstream the rebase stays
    // local and the notice says so.
    const commit = outcome.headCommit ?? null;
    const pushError = outcome.pushError?.trim() ?? null;
    if (pushError) {
      return {
        kind: "rebased",
        level: AI_REBASE_LEVEL,
        notice: { kind: "warning", key: "git.aiRebasePushFailed", params: { branch: displayRef, current, message: pushError } },
        session: null,
      };
    }
    const pushed = outcome.pushed === true;
    return {
      kind: "rebased",
      level: AI_REBASE_LEVEL,
      notice: pushed
        ? commit
          ? { kind: "success", key: "git.aiRebaseRebasedCommitPushed", params: { branch: displayRef, current, commit } }
          : { kind: "success", key: "git.aiRebaseRebasedPushed", params: { branch: displayRef, current } }
        : commit
          ? { kind: "success", key: "git.aiRebaseRebasedCommit", params: { branch: displayRef, current, commit } }
          : { kind: "success", key: "git.aiRebaseRebased", params: { branch: displayRef, current } },
      session: null,
    };
  }

  // `conflicts`: the checkout is mid-rebase, so the work moves to a session. The
  // prompt carries the level's own verification block, so what the row promised is
  // what the reader is told to run — and the notice says the level, because "a
  // session is finishing the rebase" alone does not say how hard it will check.
  const prompt = t("git.aiRebasePrompt", {
    branch: displayRef,
    current,
    cwd,
    count,
    conflicts: formatConflictList(outcome.conflicts),
    level: levelName,
    verify: t(AI_REBASE_LEVEL_KEYS.verify),
  })
    // The worktree's own sentence, appended only when the rebase is in a worktree:
    // the general prompt names `.git/rebase-merge`, and a linked checkout keeps that
    // record one directory deeper.
    + (folder ? `\n\n${t("git.aiRebasePromptWorktree", { folder, cwd })}` : "");
  return {
    kind: "conflicts",
    level: AI_REBASE_LEVEL,
    notice: folder
      ? {
          kind: "info",
          key: "git.aiRebaseConflictsWorktree",
          params: { branch: displayRef, current, count, level: levelName, folder },
        }
      : {
          kind: "info",
          key: "git.aiRebaseConflicts",
          params: { branch: displayRef, current, count, level: levelName },
        },
    session: { cwd, prompt },
  };
}

/** The folder's own name, for a sentence that names a checkout in one word. */
function folderName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
