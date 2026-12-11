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
// **One drawing, every place**, the rule `components/SideChatIcon.tsx` states: render
// these paths, never a copy of them in a component.

import type { CSSProperties } from "react";

/** The shield: a crest with its point at the bottom. */
export const EVALUATOR_SHIELD = "M12 3l7 3v5c0 4.2-2.9 7.7-7 9-4.1-1.3-7-4.8-7-9V6l7-3z";
/** The verdict: a check centred in the crest. */
export const EVALUATOR_CHECK = "M9 11.5l2 2 4-4";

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
