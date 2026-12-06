"use client";

// The app's Artifacts glyph: four squares, the pages, previews and files this page lists
// across every conversation.
//
// One drawing, two places: the sidebar's Artifacts row (the mark the reader clicks to open
// the page) and the header's title (the page the reader is standing in). The pair is asked of
// this file so the entry and the page never drift into two shapes for one feature —
// `components/PageKindIcon.tsx` renders the same glyph for the header.

interface Props {
  /** Pixel box. A row glyph and a header glyph cannot share one size, so it is a prop. */
  size?: number;
  strokeWidth?: number;
  className?: string;
}

export function ArtifactsGridIcon({ size = 14, strokeWidth = 2, className }: Props) {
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
      aria-hidden="true"
    >
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  );
}
