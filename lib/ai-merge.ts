/**
 * What to do with git's answer to the branch menu's **AI Merge**.
 *
 * The Git panel runs git (`mergeBranchForAgent` in `lib/git/commands.ts`) and
 * knows nothing about sessions; the shell starts sessions and knows nothing
 * about git. This is the seam between them, kept pure so the three outcomes are
 * testable without a repository, a browser, or a model:
 *
 * - git finished (a merge commit, or nothing to do) → a notice, no session.
 * - git stopped on conflicts and left the checkout **mid-merge** → a session in
 *   the same project, prompted with the conflicted paths and the rules it must
 *   finish the merge by: resolve both sides, verify, commit, push.
 * - git refused to merge at all → git's own words, and no session, because
 *   there is no merge in progress to finish.
 */
import type { AgentMergeOutcome } from "./git/types";
import type { Translate } from "./i18n/types";

/** The four shapes of git's answer, in the app's words. */
export type AiMergePlan = {
  kind: "merged" | "upToDate" | "conflicts" | "failed";
  /** The notice the shell shows. */
  notice: { kind: "success" | "info" | "warning"; key: string; params: Record<string, string | number> };
  /** The session to start, when one is needed. */
  session: { cwd: string; prompt: string } | null;
};

/** git's own sentence for a merge with nothing to do; its exit code is 0. */
export function isAlreadyUpToDate(message: string): boolean {
  return /already up to date/i.test(message);
}

/** The conflicted paths, as the prompt's list. An empty list still points the
 *  reader at `git status`, because a rename/delete conflict leaves `git diff
 *  --diff-filter=U` with paths that are not both sides of a file. */
export function formatConflictList(conflicts: readonly string[]): string {
  if (conflicts.length === 0) return "- (see `git status`)";
  return conflicts.map((path) => `- ${path}`).join("\n");
}

export function planAiMerge(args: {
  outcome: AgentMergeOutcome;
  /** The name the row showed: `feature/x`, or `origin/feature` for a remote row. */
  displayRef: string;
  /** The repository the merge ran in — the session's project. */
  cwd: string;
  t: Translate;
}): AiMergePlan {
  const { outcome, displayRef, cwd, t } = args;
  const current = outcome.currentBranch ?? "HEAD";
  const count = outcome.conflicts.length;

  if (outcome.status === "failed") {
    // git's own words when it has them. Without them the notice is the shorter
    // sentence, not this key with `{message}` left in it: an untranslated
    // placeholder is a bug tsc and eslint never see, and the app's usage gate
    // (`lib/i18n/usage.test.mjs`) reads exactly that shape.
    const reason = outcome.message.trim();
    return {
      kind: "failed",
      notice: reason
        ? {
            kind: "warning",
            key: "git.aiMergeFailed",
            params: { branch: displayRef, message: reason },
          }
        : { kind: "warning", key: "git.aiMergeFailedNoReason", params: { branch: displayRef } },
      session: null,
    };
  }

  if (outcome.status === "merged") {
    const upToDate = isAlreadyUpToDate(outcome.message);
    return {
      kind: upToDate ? "upToDate" : "merged",
      notice: upToDate
        ? { kind: "info", key: "git.aiMergeUpToDate", params: { branch: displayRef, current } }
        : { kind: "success", key: "git.aiMergeMerged", params: { branch: displayRef, current } },
      session: null,
    };
  }

  // `conflicts`: the checkout is mid-merge, so the work moves to a session.
  const prompt = t("git.aiMergePrompt", {
    branch: displayRef,
    current,
    cwd,
    count,
    conflicts: formatConflictList(outcome.conflicts),
  });
  return {
    kind: "conflicts",
    notice: {
      kind: "info",
      key: "git.aiMergeConflicts",
      params: { branch: displayRef, current, count },
    },
    session: { cwd, prompt },
  };
}
