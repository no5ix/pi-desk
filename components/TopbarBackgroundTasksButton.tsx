"use client";

// The Background Tasks control in the title row, beside the subagent counts
// (components/AppShell.tsx). It wears the row's own pill — the class the subagent counts wear —
// because it is the same kind of control in the same row: a count of work that opens a card under
// itself, at the same size. The glyph is the whole control and a number joins it only above zero:
// the row already says what it counts (the subagent counts beside it carry no word either), and a
// `0` is the news that nothing is running, which is exactly when the shell stops showing the chip.
// The title names the card in every language.
//
// The states add only what the row's pill does not say: the head glyph breathes green while a task
// runs and lies still when none does. The pulse is the app's promise that work is arriving, so an
// idle head never moves — not even for an unread failure; a finished task has nothing arriving.
// Its ink turns warning for that failure, and that ink is the whole failure signal: a ⚠ beside a
// task glyph already painted warning is the same news twice in a 30px chip.
//
// The numbers are the extension's own counts, streamed by the extensions themselves
// (hooks/useBackgroundTasksRunning.ts); the control adds nothing. They are the counts of the
// conversation the header is showing — the same conversation the card it opens lists — so the
// number always answers the question the card can check.

import { forwardRef } from "react";
import { BackgroundTasksIcon } from "./BackgroundTasksIcon";

interface Props {
  running: number;
  unseenFailed: number;
  tasksOpen: boolean;
  onToggle: () => void;
  title: string;
}

export const TopbarBackgroundTasksButton = forwardRef<HTMLButtonElement, Props>(
  ({ running, unseenFailed, tasksOpen, onToggle, title }, ref) => {
    return (
      <button
        ref={ref}
        type="button"
        className={[
          // The row's own pill, the class the subagent counts wear: the chip is the same control
          // in the same row, so it takes the pill, the hover wash, the focus ring and the glyph
          // sizing from that rule (app/native-theme.css) and adds only its states below.
          "app-topbar-subagents",
          "bg-tasks-chip",
          running > 0 ? "is-running" : "is-idle",
          unseenFailed > 0 ? "has-failed" : "",
          tasksOpen ? "is-open" : "",
        ].filter(Boolean).join(" ")}
        onClick={onToggle}
        onKeyDown={(event) => {
          // Enter and Space open the card, the same as a click. Escape is the shell's.
          if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
            event.preventDefault();
            onToggle();
          }
        }}
        data-background-tasks-button=""
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={tasksOpen}
      >
        <span className="bg-tasks-head-mark">
          <BackgroundTasksIcon size={13.5} strokeWidth={2.1} />
        </span>
        {/* Only a number that is not zero is a count of work. The chip's own gate hides it at
            zero, and a chat whose extension is silent reaches the same place: the glyph alone. */}
        {running > 0 && <span className="bg-tasks-chip-count">{running}</span>}
      </button>
    );
  },
);

TopbarBackgroundTasksButton.displayName = "TopbarBackgroundTasksButton";
