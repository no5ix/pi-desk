"use client";

/**
 * The Resource dashboard's glyphs.
 *
 * The app draws its icons as lucide **paths**, inline, on the 24 grid, stroked in the current ink
 * (`components/MarkdownMenuButton.tsx` says it plainly) — it ships no icon package, and a
 * dashboard that pulls one in for nine glyphs is a dependency for one page. These are the same
 * paths, and `aria-hidden` because every one of them sits beside the word it illustrates.
 */

const GLYPHS = {
  gauge: ["m12 14 4-4", "M3.34 19a10 10 0 1 1 17.32 0"],
  activity: ["M22 12h-4l-3 9L9 3l-3 9H2"],
  server: [
    "M4 2h16a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z",
    "M4 15h16a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2z",
    "M6 5h.01",
    "M6 18h.01",
  ],
  database: [
    "M12 2c4.97 0 9 1.343 9 3s-4.03 3-9 3-9-1.343-9-3 4.03-3 9-3z",
    "M3 5v14c0 1.657 4.03 3 9 3s9-1.343 9-3V5",
    "M3 12c0 1.657 4.03 3 9 3s9-1.343 9-3",
  ],
  radio: [
    "M4.9 19.1C1 15.2 1 8.8 4.9 4.9",
    "M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5",
    "M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5",
    "M19.1 4.9C23 8.8 23 15.2 19.1 19.1",
    "M12 12h.01",
  ],
  code: ["m16 18 6-6-6-6", "m8 6-6 6 6 6"],
  layers: [
    "m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z",
    "m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65",
    "m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65",
  ],
  alert: ["m21.73 18-8-18a2 2 0 0 0-3.48 0l-8 18A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z", "M12 9v4", "M12 17h.01"],
  refresh: [
    "M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8",
    "M3 3v5h5",
    "M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16",
    "M16 16h5v5",
  ],
  // The polling switch's pair: two bars stop the timer, the triangle starts it again.
  pause: ["M15 4v16", "M9 4v16"],
  play: ["m6 4 13 8-13 8V4z"],
  // The tree's expander: a chevron that rotates 90° when its group is open.
  chevron: ["m9 18 6-6-6-6"],
} as const;

export type ResourceGlyphName = keyof typeof GLYPHS;

export function ResourceGlyph({
  name,
  size = 14,
  strokeWidth = 1.75,
  className,
}: {
  name: ResourceGlyphName;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {GLYPHS[name].map((path) => (
        <path key={path} d={path} />
      ))}
    </svg>
  );
}
