"use client";

// Fork-owned: the conversation header's evaluator mark, drawn right after the branch name.
//
// The supervisor's judge is a conversation of its own (`relation.kind === "evaluator"`,
// `lib/supervisor-evaluator-store.ts`): it opens when the worker is blocked or stalled, reads the
// worker's transcript, and answers the coordinator with a verdict. The header already says the
// conversation is *watched* — the dot in front of the title, `components/TopbarSupervisorSwitch.tsx`
// — and says nothing about a judge reading it right now, which is the moment the reader is most
// likely to be watching the screen for. The mark is that second fact, next to the work it belongs to.
//
// **Two states, two drawings, one glyph.** Running: the shield breathes, on the app's one
// "work is going" beat (`.agent-status-icon--pulse`, the subagent head's and the task list's).
// Completed: the same shield, standing still — the app's rule that a finished thing never moves
// (`app/native-theme.css`: "A stalled run must not breathe: the pulse is the app's promise that
// work is arriving"). A count is never painted: one mark is the row's, and the tip carries the numbers.
//
// **The shield, not a copy of it.** `components/EvaluatorIcon.tsx` is the app's one evaluator
// drawing and the sidebar's row leads with it; the composer's Send disc wears the same paths
// (`components/ChatInput.tsx`). One shape, one meaning, every place.
//
// **A control, with the app's tip.** Like the branch and the project beside it, it answers hover,
// focus **or a tap** with the app's own tip (`components/TopbarTip.tsx`) — a native `title` never
// opens on a phone — and its click opens the evaluator's conversation, the only place the verdict
// can be read. The row is a row of controls; a decoration that cannot be followed would be the one
// mark in the header that shows news and refuses to show what it says.

import { useI18n } from "@/hooks/useI18n";
import { EvaluatorIcon } from "./EvaluatorIcon";
import { TopbarTip, TopbarTipRow, useTopbarTip } from "./TopbarTip";

export function TopbarEvaluatorChip({
  running,
  total,
  onOpenEvaluator,
}: {
  running: number;
  total: number;
  /** Opens the evaluator's own conversation — the only place its verdict can be read. */
  onOpenEvaluator: () => void;
}) {
  const { t } = useI18n();
  const isRunning = running > 0;
  const { tipId, pop, pos, tipRef, triggerProps } = useTopbarTip<HTMLButtonElement>({
    activate: () => {
      onOpenEvaluator();
      return true;
    },
  });
  return (
    <span
      className="app-topbar-evaluator app-topbar-evaluator--chip"
      data-running={isRunning ? "true" : "false"}
    >
      <button
        {...triggerProps}
        className="app-topbar-evaluator-hit"
        aria-label={t(isRunning ? "topbar.evaluatorRunning" : "topbar.evaluatorCompleted")}
      >
        {/* The breath is the app's shared running beat, applied to the glyph itself: the row's
            other running marks (the subagent head, the task list) breathe the same way. */}
        <EvaluatorIcon
          size={11}
          strokeWidth={2}
          className={isRunning ? "agent-status-icon--pulse" : undefined}
        />
      </button>
      {pop.mounted ? (
        <TopbarTip tipId={tipId} pos={pos} tipRef={tipRef} closing={pop.closing}>
          <TopbarTipRow
            label={t("topbar.evaluator")}
            value={t(isRunning ? "topbar.evaluatorStateRunning" : "topbar.evaluatorStateCompleted")}
          />
          <span className="app-topbar-tip-hint">
            {t("topbar.evaluatorCount", { count: total })}
          </span>
        </TopbarTip>
      ) : null}
    </span>
  );
}
