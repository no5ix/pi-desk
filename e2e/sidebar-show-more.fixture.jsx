import { useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { animateSidebarExpansion, applySidebarFold, useProjectFold } from "@/lib/sidebar-fold-motion";

/**
 * The sidebar project fold plus its "Show 5 more" row, in a real browser.
 *
 * Reproduces the DOM contract of components/SessionSidebar.tsx: the folding
 * `.sidebar-project-tree-children` (inline `ref` → `applySidebarFold`, the
 * `data-fold` attribute React paints), session rows, and the
 * `.sidebar-project-tree-show-more` row **inside** the fold that grows the
 * window by MAX_VISIBLE_PROJECT_SESSIONS rows — measuring the box's height
 * **before** the rows arrive and growing it with `animateSidebarExpansion`
 * in the layout effect, exactly as the sidebar's `growFromRef` does.
 *
 * The group carries `alwaysVisible` rows — the project's pinned, running,
 * Send Later and unread families, which the preview window always shows. The
 * user's report (auto-toc, ten such rows): the first click on "Show 5 more"
 * did nothing and the second worked, because the window
 * `Math.max(5 * (pages + 1), alwaysVisible)` drew the same ten rows for the
 * first page (max(10, 10) = 10) and only the second page grew it. The window
 * is additive now — the always-visible base plus five rows of recency per
 * page — so every click reveals exactly five more rows.
 */
const PROJECTS = [
  {
    root: "/repo/auto-toc",
    name: "auto-toc",
    alwaysVisible: 10,
    sessions: Array.from({ length: 26 }, (_, i) => `auto-toc session ${i + 1}`),
  },
];
const MAX = 5;

function Project({ group, fold }) {
  const [pages, setPages] = useState(0);
  const isCollapsed = fold.collapsed.has(group.root);
  const mounted = !isCollapsed || fold.closing.has(group.root);
  // The shipped window rule (components/SessionSidebar.tsx): the always-visible
  // base, plus MAX rows of recency for every extra page.
  const visible = Math.max(MAX, group.alwaysVisible) + MAX * pages;
  const rows = group.sessions.slice(0, visible);
  // The shipped growth (components/SessionSidebar.tsx): the box measures its
  // height BEFORE the rows arrive (the button's click), and the layout effect
  // grows it to the height it reaches — animateSidebarExpansion, the same
  // measured-height curve as the fold.
  const childrenBoxRef = useRef(null);
  const growFromRef = useRef(null);
  useLayoutEffect(() => {
    const from = growFromRef.current;
    if (from === null) return;
    growFromRef.current = null;
    if (childrenBoxRef.current) animateSidebarExpansion(childrenBoxRef.current, from);
  });
  return (
    <div className="sidebar-project-tree-group">
      <button
        type="button"
        className="sidebar-project-tree-row"
        data-project={group.root}
        aria-expanded={!isCollapsed}
        onClick={() => fold.toggle(group.root)}
      >
        <span className="sidebar-project-tree-name">{group.name}</span>
      </button>
      {mounted ? (
        <div
          className="sidebar-project-tree-children"
          data-fold={isCollapsed ? "closing" : "opening"}
          ref={(element) => {
            childrenBoxRef.current = element;
            if (!element) return;
            applySidebarFold(element, {
              closed: isCollapsed,
              animateOpen: fold.opening.has(group.root),
              onSettled: () => fold.settle(group.root),
            });
          }}
        >
          {rows.map((label) => (
            <div key={label} className="session-item" data-sidebar-tree-row>
              {label}
            </div>
          ))}
          {group.sessions.length > visible ? (
            <button
              type="button"
              className="sidebar-project-tree-show-more"
              onClick={() => {
                growFromRef.current = childrenBoxRef.current?.offsetHeight ?? null;
                setPages((p) => p + 1);
              }}
            >
              Show 5 more
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Fixture() {
  const [collapsed, setCollapsed] = useState(() => new Set(["/repo/auto-toc"]));
  const fold = useProjectFold(collapsed);
  const view = {
    collapsed,
    closing: fold.closing,
    opening: fold.opening,
    settle: fold.settle,
    toggle: (root) => setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(root)) next.delete(root);
      else next.add(root);
      return next;
    }),
  };
  return (
    <div className="sidebar-project-tree">
      {PROJECTS.map((group) => (
        <Project key={group.root} group={group} fold={view} />
      ))}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
