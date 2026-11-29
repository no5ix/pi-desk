/**
 * What to do with git's answer to the branch menu's **AI Merge**.
 *
 * The Git panel runs git (`mergeWithAgentHandoff` in `lib/git/commands.ts`) and
 * knows nothing about sessions; the shell starts sessions and knows nothing
 * about git. This is the seam between them, kept pure so every outcome is
 * testable without a repository, a browser, or a model:
 *
 * - git finished (a merge commit, a fast-forward, or nothing to do) → a notice,
 *   no session, and — for a real merge — a **push**: the repository's own
 *   workflow ends with the branch on the remote, and the shell reports a push
 *   that failed as a merge that succeeded locally.
 * - git stopped on conflicts and left the checkout **mid-merge** → a session in
 *   the same project, prompted with the conflicted paths and the rules it must
 *   finish the merge by: resolve both sides, verify, commit, push.
 * - git refused (or the pre-flight refused) → git's/the app's own words, no
 *   session and no push, because there is no merge in progress to finish and
 *   nothing was touched.
 */
import type { AgentMergeOutcome } from "./git/types";
import type { Translate } from "./i18n/types";

/** The shapes of git's answer, in the app's words. */
export type AiMergePlanKind =
  | "merged"
  | "fastForward"
  | "upToDate"
  | "conflicts"
  | "failed";

export type AiMergePlan = {
  kind: AiMergePlanKind;
  /** The notice the shell shows. */
  notice: { kind: "success" | "info" | "warning"; key: string; params: Record<string, string | number> };
  /** The session to start, when one is needed. */
  session: { cwd: string; prompt: string } | null;
  /**
   * The branch to push after a clean merge, and the upstream git reported (null
   * when the branch has none, which the shell says instead of pushing into a
   * remote the user never configured).
   */
  push: { cwd: string; branch: string; upstream: string | null } | null;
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
    // A pre-flight refusal already carries the app's sentence (a merge already
    // in progress, a detached HEAD, uncommitted changes, a ref that is gone),
    // so the plan puts it in `{message}` rather than paraphrasing it into
    // vagueness. git's own words are used the same way for a merge it ran and
    // refused. Without a message, the notice is the shorter sentence, not this
    // key with `{message}` left in it: an untranslated placeholder is a bug tsc
    // and eslint never see, and the app's usage gate (`lib/i18n/usage.test.mjs`)
    // reads exactly that shape.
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
      push: null,
    };
  }

  if (outcome.status === "merged") {
    if (isAlreadyUpToDate(outcome.message)) {
      return {
        kind: "upToDate",
        notice: { kind: "info", key: "git.aiMergeUpToDate", params: { branch: displayRef, current } },
        session: null,
        push: null,
      };
    }
    // git made the commit, so no one writes one. What is left is the
    // repository's own last step — the branch on the remote — and a fast-forward
    // says so plainly, because a fast-forward has no merge commit to name.
    const commit = outcome.mergeCommit ?? null;
    return {
      kind: commit ? "merged" : "fastForward",
      notice: commit
        ? {
            kind: "success",
            key: "git.aiMergeMergedCommit",
            params: { branch: displayRef, current, commit },
          }
        : { kind: "success", key: "git.aiMergeFastForward", params: { branch: displayRef, current } },
      session: null,
      push: { cwd, branch: current, upstream: outcome.upstream ?? null },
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
    push: null,
  };
}

/**
 * The notice after the push the plan asked for. A merge that is in the tree and
 * not on the remote is a half-finished operation, so the wording keeps the two
 * facts apart: the merge succeeded, and this is what the push said.
 */
export function planAiMergePush(args: {
  plan: AiMergePlan;
  pushError: string | null;
}): { kind: "success" | "warning"; key: string; params: Record<string, string | number> } {
  const { plan, pushError } = args;
  const branch = plan.push?.branch ?? "HEAD";
  if (pushError) {
    return {
      kind: "warning",
      key: "git.aiMergePushFailed",
      params: { branch, message: pushError },
    };
  }
  return { kind: "success", key: "git.aiMergePushed", params: { branch } };
}
