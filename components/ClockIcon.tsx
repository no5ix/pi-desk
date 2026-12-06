"use client";

/**
 * The app's clock glyph, shared by every place a duration is shown: the
 * conversation header's live time, a finished turn's length beside Copy, and a
 * message's own time beside its model. It inherits the row's colour, so each
 * caller styles it with its label.
 *
 * It is also the Scheduled page's glyph — the sidebar's row and the header's title both
 * draw it through `ScheduledPageIcon` (components/PageKindIcon.tsx), the page's one mark.
 */
export function ClockIcon({ size = 11, strokeWidth = 2, className }: { size?: number; strokeWidth?: number; className?: string }) {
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
      style={{ flex: "0 0 auto" }}
    >
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15.5 14" />
    </svg>
  );
}
