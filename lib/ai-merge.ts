/**
 * What to do with git's answer to the branch menu's **AI Merge**.
 *
 * The Git panel runs git (`mergeWithAgentHandoff` in `lib/git/commands.ts`) and
 * knows nothing about sessions; the shell starts sessions and knows nothing
 * about git. This is the seam between them, kept pure so every outcome is
 * testable without a repository, a browser, or a model:
 *
 * The branch row asks for one of three **verification levels** (L1 Routine,
 * L2 Significant, L3 High risk — the same three as `docs/merge-verification.md`)
 * and names it as its label. git's half does not care: the level is what the
 * reader that finishes a conflicted merge is told to verify at, so the level
 * reaches the plan and the plan alone writes it into the prompt.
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

/**
 * How hard the reader must verify a conflicted merge, chosen by the menu row:
 *
 * - `routine` (L1): the diff and the resolution reviewed, the tests that cover
 *   the change, typecheck/lint where the change calls for them.
 * - `significant` (L2): focused tests per area, lint and typecheck, and the
 *   relevant integration tests, all on the merged tree.
 * - `high` (L3): the target baseline read from CI, focused tests for every
 *   affected area, the integration/E2E/build checks the changed surface calls
 *   for, and every failure classified against that baseline.
 *
 * No level asks for the full unit suite: `npm test` is CI's whole-tree run, and
 * an agent never runs it at L1, L2, or L3 (`docs/merge-verification.md`). The
 * level changes how much focused coverage the merge needs, never the scope of a
 * sweep.
 *
 * The names are the repository's own (`docs/merge-verification.md`), so a merge
 * the app verifies and a merge a developer verifies are read the same way.
 */
export type AiMergeRiskLevel = "routine" | "significant" | "high";

/** The menu's order: the routine level first, the one that costs the most last. */
export const AI_MERGE_LEVELS: readonly AiMergeRiskLevel[] = ["routine", "significant", "high"];

/**
 * The words each level is said with, in one place: the menu row, the notice,
 * the tooltip and the prompt's verification step all read the same keys, so a
 * row cannot promise a level the prompt does not ask for. `label` is the menu's
 * full row ("AI merge L1 Routine"); `short` is the same level inside a sentence
 * ("… and verify at L1 Routine").
 */
export const AI_MERGE_LEVEL_KEYS: Record<
  AiMergeRiskLevel,
  { label: string; short: string; verify: string }
> = {
  routine: { label: "git.branchAiMergeL1", short: "git.aiMergeLevelL1", verify: "git.aiMergeVerifyL1" },
  significant: { label: "git.branchAiMergeL2", short: "git.aiMergeLevelL2", verify: "git.aiMergeVerifyL2" },
  high: { label: "git.branchAiMergeL3", short: "git.aiMergeLevelL3", verify: "git.aiMergeVerifyL3" },
};

export type AiMergePlan = {
  kind: AiMergePlanKind;
  /** The level the row asked for, echoed so the notices and tests name it. */
  level: AiMergeRiskLevel;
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
  /** The verification level the row's label named. */
  level: AiMergeRiskLevel;
  t: Translate;
}): AiMergePlan {
  const { outcome, displayRef, cwd, level, t } = args;
  const current = outcome.currentBranch ?? "HEAD";
  const count = outcome.conflicts.length;
  const levelKeys = AI_MERGE_LEVEL_KEYS[level];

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
      level,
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
        level,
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
      level,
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
  // This is the only answer the level changes: a merge git finished needs no
  // verification, and a merge git refused touched nothing. The prompt carries
  // the level's own verification block, so what the menu promised is what the
  // reader is told to run — and the notice says which level is running, because
  // "a session is finishing the merge" alone does not say how hard it will check.
  const levelName = t(levelKeys.short);
  const prompt = t("git.aiMergePrompt", {
    branch: displayRef,
    current,
    cwd,
    count,
    conflicts: formatConflictList(outcome.conflicts),
    level: levelName,
    verify: t(levelKeys.verify),
  });
  return {
    kind: "conflicts",
    level,
    notice: {
      kind: "info",
      key: "git.aiMergeConflicts",
      params: { branch: displayRef, current, count, level: levelName },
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
