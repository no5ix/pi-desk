"use client";

// Fork-owned: the glyphs of a file header's view strip (`Source / Preview / Diff / Edit`).
//
// The strip's tabs used to be four words in a 40px header: `Source`, `Preview`, `Diff`,
// `Edit` cost the row about 200px, and a narrow panel paid for them by losing the controls
// in front of it (the wrap, the outline, the mention). The glyph says the same view in a
// 30px tab, and the words stay where they are used: the tab's tooltip, its accessible name,
// and `.file-viewer-mode-label`'s text — present for the screen reader and the tab's own
// text measurement, painted nowhere.
//
// **One drawing, every place.** The file header's strip and the artifact panel's
// Source/Preview pair render these paths, so one view never has two marks ten pixels apart.
//
// The marks:
//  - `source` — the code chevrons (`</>`): the file's own text.
//  - `preview` — the eye: the file rendered.
//  - `diff` — a minus row above a plus row: the lines a change took out and put in.
//  - `edit` — the pencil: the buffer is typed in.
//
// The set also carries the header's **Save** chip mark (the disk): the same 24-unit box,
// the same stroke, so the chip at the row's leading edge is drawn by the same hand as the
// tabs beside it.
//
// Drawn on the row's 24-unit box with round caps, the same stroke language as the
// mention, the wrap and the outline glyphs beside them in the header's cluster.

import type { CSSProperties } from "react";

/** The chevron pair (`</>`) — a file's source text. */
export const SOURCE_CHEVRONS = ["m16 18 6-6-6-6", "m8 6-6 6 6 6"];
/** The eye: the rendered document. */
export const PREVIEW_EYE = "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z";
export const PREVIEW_PUPIL = { cx: 12, cy: 12, r: 3 } as const;
/** A minus row over a plus row: the change.
 *
 *  Centred in the 24-unit box on both axes, like the chevron pair beside it (x 6..18,
 *  y 6..18). The first drawing hung off centre on both: the rows ran x 3..11, so the
 *  mark rode the box's left edge, and the plus's arm descended to y 21 under a minus at
 *  y 7, so its ink was centred at y 14 — two units below the box's centre. The tab
 * *centres its svg box* (`.file-viewer-mode-switch > .file-viewer-mode-button > svg`),
 *  so an off-centre drawing inside the box is a mark off-centre in the button. */
export const DIFF_ROWS = ["M8 6h8", "M8 14h8", "M12 10v8"];
/** The pencil. */
export const EDIT_PENCIL = ["M12 20h9", "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"];
/** The disk: write the buffer to the file. */
export const SAVE_DISK = [
  "M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z",
  "M17 21v-8H7v8",
  "M7 3v5h8",
];

export type FileViewModeGlyph = "source" | "preview" | "diff" | "edit";

interface GlyphProps {
  /** Pixel box. The header's strip and a header's other controls share 14px; a caller
   *  in a taller row passes its own. */
  size?: number;
  strokeWidth?: number;
  className?: string;
  style?: CSSProperties;
}

function Glyph({ size = 14, strokeWidth = 1.75, className, style, mode }: GlyphProps & { mode: FileViewModeGlyph }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      aria-hidden="true"
    >
      {mode === "source" && SOURCE_CHEVRONS.map((d) => <path key={d} d={d} />)}
      {mode === "preview" && (
        <>
          <path d={PREVIEW_EYE} />
          <circle cx={PREVIEW_PUPIL.cx} cy={PREVIEW_PUPIL.cy} r={PREVIEW_PUPIL.r} />
        </>
      )}
      {mode === "diff" && DIFF_ROWS.map((d) => <path key={d} d={d} />)}
      {mode === "edit" && EDIT_PENCIL.map((d) => <path key={d} d={d} />)}
    </svg>
  );
}

/** The glyph of one display mode, for the tab that picks it. */
export function FileViewModeIcon({ mode, ...props }: GlyphProps & { mode: FileViewModeGlyph }) {
  return <Glyph mode={mode} {...props} />;
}

/** The disk, for the file header's Save chip. */
export function FileSaveIcon({ size = 14, strokeWidth = 1.75, className, style }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      aria-hidden="true"
    >
      {SAVE_DISK.map((d) => <path key={d} d={d} />)}
    </svg>
  );
}
