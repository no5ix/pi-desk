"use client";

import { useI18n } from "@/hooks/useI18n";
import { ResourcesPageIcon } from "../PageKindIcon";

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
 * glyph is the gauge, drawn by `components/PageKindIcon.tsx` — the same drawing the top bar leads the
 * page's title with for `?view=resources`, so the row, the bar and the page are one mark (and the
 * page therefore paints no title of its own: the bar's words are the page's name).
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
      <ResourcesPageIcon size={14} />
      <span className="sidebar-scheduled-label">{t("sidebar.resource")}</span>
    </button>
  );
}
