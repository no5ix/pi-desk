"use client";

// Fork-owned: the app's one "this row has sessions collapsed under it" glyph.
//
// The mark sits at the head of a row's fold toggle, beside the count of everything folded
// below it. The family is every kind that nests (lib/session-family.ts): the subagent runs the
// session delegated, the side chats forked off it, and the supervisor's evaluator that judges
// it. One mark therefore has to say "a stack of conversations, of no particular kind" — the
// shape is a stack: a plate on top and two more beneath it.
//
// It is deliberately NOT the subagent robot. The robot is the mark of a *delegated run*, and
// the sidebar draws it on each run's own row; it used to sit at the head of the fold toggle
// too, which made the whole family read as subagents — a row whose only child is a side chat,
// or an evaluator, was labelled with the glyph of a run that delegated nothing. The nested
// rows keep the robot, the side-chat bubble and the evaluator's shield; the toggle's head is
// the stack, so the count next to it is not tied to one kind.
//
// **One drawing, every place**, the rule `components/SideChatIcon.tsx` states: render these
// paths, never a copy of them in a component.

import type { CSSProperties } from "react";

/** The top of the stack: a plate seen in perspective. */
export const FAMILY_STACK_TOP = "M12 3 3 7.5l9 4.5 9-4.5L12 3Z";
/** The plate under it, and the one under that: two chevron lines, the stack's edges. */
export const FAMILY_STACK_LAYERS = "M3 12.5 12 17l9-4.5M3 17 12 21.5l9-4.5";

export function FamilyStackIcon({
  size = 14,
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
      <path d={FAMILY_STACK_TOP} />
      <path d={FAMILY_STACK_LAYERS} />
    </svg>
  );
}
