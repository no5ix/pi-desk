"use client";

// The workspace pages' glyphs: **one drawing per page**, shared by the sidebar's row and the
// header's title.
//
// A page is opened by a sidebar row's glyph and read by the title in the header band. When
// those two draw different shapes, the row and the page stop reading as one thing, so both ask
// this file: a row imports its own glyph, and the header asks for the page's glyph by the view
// it opened (`PageKindGlyph`).
//
// The header renders the glyph as an **svg**, never a wrapping element: `.app-topbar-title-line >
// span` is the title's text — `components/AppShell.topbar-branch.test.mjs` pins that it stays the
// row's first span, and `e2e/title-feedback.mjs` reads its text — so a wrapper span would move the
// selector every one of those readers uses.
//
// `tasks` is the activity pulse of the Tasks row (the page is the live overview of running and
// waiting sessions), not `BackgroundTasksIcon`: that glyph belongs to the extension's background
// shell tasks — the header chip, the card's head, a sidebar row's running mark — and borrowing it
// for a different page would make one glyph name two features.

import { ArtifactsGridIcon } from "./artifacts/ArtifactsIcon";
import { ClockIcon } from "./ClockIcon";
import { ResourceGlyph } from "./resources/ResourceGlyph";

export type PageKind = "tasks" | "scheduled" | "artifacts" | "resources";

interface GlyphProps {
  /** Pixel box. A row glyph and a header glyph cannot share one size, so it is a prop. */
  size?: number;
  strokeWidth?: number;
  className?: string;
}

/** The Tasks glyph: the activity pulse the Tasks row leads with. */
export function TasksPageIcon({ size = 14, strokeWidth = 2, className }: GlyphProps) {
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
      <path d="M3 12h4l3-8 4 16 3-8h4" />
    </svg>
  );
}

/** The Scheduled glyph: the app's clock, the same one every duration label shares. */
export function ScheduledPageIcon({ size = 14, strokeWidth = 2, className }: GlyphProps) {
  return <ClockIcon size={size} strokeWidth={strokeWidth} className={className} />;
}

/** The Artifacts glyph: the four-square grid. */
export function ArtifactsPageIcon({ size = 14, strokeWidth = 2, className }: GlyphProps) {
  return <ArtifactsGridIcon size={size} strokeWidth={strokeWidth} className={className} />;
}

/** The Resources glyph: the gauge the sidebar's row and the top bar's title of the Resource page
 * both lead with — the page itself paints no title. The
 * stroke is the row glyph's 2, not the dashboard's 1.75: in the sidebar and the header this mark
 * sits at 14 px next to the other pages' glyphs, and a lighter stroke reads as a thinner drawing. */
export function ResourcesPageIcon({ size = 14, strokeWidth = 2, className }: GlyphProps) {
  return <ResourceGlyph name="gauge" size={size} strokeWidth={strokeWidth} className={className} />;
}

/** The glyph of the page the reader is standing in, for the header's title. */
export function PageKindGlyph({ view, size = 14, className }: { view: PageKind; size?: number; className?: string }) {
  if (view === "tasks") return <TasksPageIcon size={size} className={className} />;
  if (view === "scheduled") return <ScheduledPageIcon size={size} className={className} />;
  if (view === "artifacts") return <ArtifactsPageIcon size={size} className={className} />;
  return <ResourcesPageIcon size={size} className={className} />;
}
