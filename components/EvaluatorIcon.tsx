"use client";

// Fork-owned: the app's one evaluator glyph.
//
// The evaluator is the supervisor's judge: a read-only session that inspects a worker
// conversation and returns a verdict. Its mark is a shield with a check — oversight
// plus a verdict — the shape the sidebar draws at the head of the evaluator's row and
// any other place that has to say "this conversation is a worker's judge".
//
// It is deliberately not a set of scales: at the sidebar's 12px the two pans collapse
// into two dots on a beam (measured against the row's other 12px glyphs — the robot,
// the task list, the clock — each of which is two or three long strokes). The shield is
// one closed outline and one check: it keeps its shape at 12px and does not read as the
// subagent robot it sits beside.
//
// **The box is shared.** The sidebar's nested rows — a delegated run, a side chat, this judge
// — sit at one indent in one ink, so all three marks are drawn on the side-chat bubble's box:
// x 3–21, y 3–21 of the 24-unit viewBox. The shield used to span x 5–19, which made the
// evaluator's row read narrower than the side chat under it. The box the element occupies is
// one rule (`.session-item-child-glyph` in `app/native-theme.css`), the attributes the fallback.
//
// **One drawing, every place**, the rule `components/SideChatIcon.tsx` states: render
// these paths, never a copy of them in a component.

import type { CSSProperties } from "react";

/** The shield: a crest with its point at the bottom, on the side-chat bubble's box. */
export const EVALUATOR_SHIELD = "M12 3l9 3.9V12c0 4.6-3.9 7.8-9 9-5.1-1.2-9-4.4-9-9V6.9L12 3z";
/** The verdict: a check centred in the crest. */
export const EVALUATOR_CHECK = "M8.5 11.5l2.5 2.5 5-5";

export function EvaluatorIcon({
  size = 12,
  strokeWidth = 2,
  stroke = "currentColor",
  className,
  style,
}: {
  size?: number;
  strokeWidth?: number;
  stroke?: string;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      aria-hidden="true"
    >
      <path d={EVALUATOR_SHIELD} />
      <path d={EVALUATOR_CHECK} />
    </svg>
  );
}
