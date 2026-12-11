"use client";

// Fork-owned: the subagent run's own glyph, at the sidebar row's scale.
//
// A subagent run is a conversation the session delegated, and its nested row leads with the
// robot head. The sidebar's three nested kinds — a delegated run, a side chat, the supervisor's
// evaluator — sit at the same indent in the same ink, so their marks have to occupy the same
// box: the side chat's bubble spans x 3–21, y 3–21 of the 24-unit viewBox, and the robot used
// to span x 5–19, which made a delegated run read smaller than a side chat one row above it.
// The head is drawn on the bubble's box now: x 3–21, with the antenna and the crest bar
// reaching y 4 and the chin at y 19.
//
// The box the element occupies is one rule in `app/native-theme.css`
// (`.session-item-child-glyph`), the attributes are the fallback; `components/SessionSidebar.test.mjs`
// pins that the three nested glyphs share both.
//
// This is the sidebar row's mark. The header's Agents bucket, the Agents panel's row head and
// Settings each draw their robot at their own scale, and those are not nested rows — this file
// is not theirs to replace.

import type { CSSProperties } from "react";

/** The head: a rounded box on the side-chat bubble's width (x 3–21, chin at y 19). */
export const SUBAGENT_HEAD = "M5.5 7h13A2.5 2.5 0 0 1 21 9.5v5A2.5 2.5 0 0 1 18.5 17h-13A2.5 2.5 0 0 1 3 14.5v-5A2.5 2.5 0 0 1 5.5 7Z";
/** The face and the stalk: two eyes, the mouth, the antenna and its crest bar. */
export const SUBAGENT_FACE = "M8.5 11h.01M15.5 11h.01M8.5 14h7M12 7V4M10 4h4";

export function SubagentIcon({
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
      <path d={SUBAGENT_HEAD} />
      <path d={SUBAGENT_FACE} />
    </svg>
  );
}
