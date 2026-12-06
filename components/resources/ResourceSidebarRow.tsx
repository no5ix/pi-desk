"use client";

import { useI18n } from "@/hooks/useI18n";

interface Props {
  active: boolean;
  onOpen: () => void;
}

/**
 * The Resource entry, directly under Artifacts: opens the Resource Management Dashboard.
 *
 * It is the Artifacts row in every respect the sidebar cares about — the same
 * `sidebar-header-row sidebar-scheduled-row` classes, the same 14 px stroke icon, the same
 * `is-active` ink and `aria-current="page"`, the same label span — so it inherits the hover,
 * spacing and active treatment from `app/native-theme.css` instead of adding any of its own. The
 * glyph is a gauge: the page reads the app's own meters, and this is the app's only gauge.
 */
export function ResourceSidebarRow({ active, onOpen }: Props) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={`sidebar-header-row sidebar-scheduled-row sidebar-resource-row${active ? " is-active" : ""}`}
      onClick={onOpen}
      aria-current={active ? "page" : undefined}
      title={t("sidebar.resource")}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m12 14 4-4" />
        <path d="M3.34 19a10 10 0 1 1 17.32 0" />
      </svg>
      <span className="sidebar-scheduled-label">{t("sidebar.resource")}</span>
    </button>
  );
}
