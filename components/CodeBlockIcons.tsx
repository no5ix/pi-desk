/** The code header's two glyphs.
 *
 *  The header's controls are icons (2026-12): the strip is a thin band over a long block, and
 *  the words "No wrap" / "Copy" took more of it than the glyphs say — the same shapes the
 *  message row's copy control draws (components/MessageView.tsx), so one gesture is one glyph
 *  across the app. They paint in `currentColor` and are `aria-hidden`: the button carries the
 *  word, as its accessible name and its tooltip.
 */

import type { ReactNode } from "react";

const STROKE = 1.75;

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

/** Two sheets — the copy the message row and the code header share. */
export function CopyIcon() {
  return (
    <Icon>
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </Icon>
  );
}

/** The confirmation a copy answers with, for one second. */
export function CheckIcon() {
  return (
    <Icon>
      <polyline points="20 6 9 17 4 12" />
    </Icon>
  );
}

/** Text that turns the corner: the row's end, the arrow, the next row. */
export function WrapIcon() {
  return (
    <Icon>
      <polyline points="3 6 9 6 21 6" />
      <path d="M3 12h13a4 4 0 0 1 0 8H8" />
      <polyline points="11 18 8 20 11 22" />
    </Icon>
  );
}
