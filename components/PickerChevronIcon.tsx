// Fork-owned: the small down arrow that says a chip's label opens a picker (2026-07, by request).
//
// The composer's project and branch chips in the row under the card are **flat text**, never plates
// (their own rule in app/native-theme.css): the row sits under the composer card and two fills there
// compete with the card above. Flat text with a name in it reads as a page label, so nothing on the
// chip said the label is a control that opens a list of projects, branches and worktrees. The arrow
// is that answer, and the arrow alone — it wears the chip's ink, steps forward with the label's
// hover, and takes the accent while the chip's own list is open.
//
// It is one glyph shared by every chip that opens a picker (components/ComposerProjectChip.tsx and
// components/ComposerBranchMenu.tsx), so the two pickers in the row read as the same kind of control.

/**
 * The picker's arrow: a shallow chevron drawn in the chip's own ink (`currentColor`).
 *
 * `className` carries the chip's styling (`.chat-project-context-chevron` in app/native-theme.css),
 * which is where its dimmed rest colour and its states live; the glyph itself never carries a colour.
 */
export function PickerChevronIcon({ size = 11, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 10 6 6 6-6" />
    </svg>
  );
}
