import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { applySidebarFold, useProjectFold } from "@/lib/sidebar-fold-motion";

/**
 * The Projects SECTION fold, in a real browser, with projects whose own folds are
 * still running when the section expands.
 *
 * The user's report: "when I expand the Projects section it expands some of them
 * first and then expands the remaining ones, so it's not smooth". The section box
 * measures its height on the click frame; a project whose children box was still
 * animating when the section folded lands taller than that measurement. With a
 * fixed height the section is a window: the late rows are clipped and appear in
 * one jump when the height is released. The fixture drives the real engine and the
 * real CSS over the sidebar's DOM contract — the section box, the group boxes, the
 * same `useProjectFold` per loop, the same gesture rule — and adds a project whose
 * opening is deliberately still in flight when the section opens (the "late"
 * project below: its fold was clicked 60ms before the section click, exactly the
 * state the report describes).
 */
const PROJECTS = [
  { root: "/repo/early-a", name: "early-a", sessions: 8 },
  { root: "/repo/early-b", name: "early-b", sessions: 8 },
  { root: "/repo/early-c", name: "early-c", sessions: 8 },
  { root: "/repo/late", name: "late", sessions: 8 },
];

function Project({ group, fold }) {
  const isCollapsed = fold.collapsed.has(group.root);
  const mounted = !isCollapsed || fold.closing.has(group.root);
  return (
    <div className="sidebar-project-tree-group">
      <div className="sidebar-project-tree-row">
        <button
          type="button"
          className="sidebar-project-tree-row-main"
          data-project={group.root}
          aria-expanded={!isCollapsed}
          onClick={() => fold.toggle(group.root)}
        >
          <span className="sidebar-project-tree-name">{group.name}</span>
        </button>
      </div>
      {mounted ? (
        <div
          className="sidebar-project-tree-children"
          data-fold={isCollapsed ? "closing" : "opening"}
          ref={(element) => {
            if (!element) return;
            applySidebarFold(element, {
              closed: isCollapsed,
              animateOpen: fold.opening.has(group.root),
              onSettled: () => fold.settle(group.root),
            });
          }}
        >
          {Array.from({ length: group.sessions }, (_, index) => (
            <div key={index} className="session-item" data-sidebar-tree-row>
              {group.name} session {index + 1}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const NO_FOLDED = new Set();
const SECTION_FOLDED = new Set(["projects"]);

export function Fixture() {
  const [sectionFolded, setSectionFolded] = useState(true);
  const [collapsed, setCollapsed] = useState(() => new Set(PROJECTS.map((group) => group.root)));
  const gestureRef = useRef(false);
  const sectionFold = useProjectFold(sectionFolded ? SECTION_FOLDED : NO_FOLDED);
  const projectFold = useProjectFold(collapsed);
  const sectionMounted = !sectionFolded
    || (gestureRef.current && sectionFold.closing.has("projects"));
  return (
    <div className="sidebar-project-tree" data-testid="tree">
      <div className="sidebar-project-tree-header">
        <button
          type="button"
          className="sidebar-chats-title"
          data-sidebar-tree-row
          aria-expanded={!sectionFolded}
          onClick={() => {
            gestureRef.current = true;
            setSectionFolded((folded) => !folded);
          }}
        >
          <span className="sidebar-project-tree-title">Projects</span>
        </button>
        {/* The section menu's "Expand all projects" (SessionSidebar's
            expandAllProjects): it opens every project's fold — the
            `opening` set — while the section is still folded. Expanding
            the section right after mounts every children box into its
            own opening transition, so the section's measured end height
            (rows only, every box at zero) is far below the final content:
            the two-phase expansion, deterministically. */}
        <button
          type="button"
          data-testid="expand-all"
          onClick={() => setCollapsed(new Set())}
        >
          Expand all projects
        </button>
      </div>
      {sectionMounted && (
        <div
          className="sidebar-projects-section-body"
          data-fold={sectionFolded ? "closing" : "opening"}
          ref={(element) => {
            if (!element) return;
            applySidebarFold(element, {
              closed: sectionFolded,
              animateOpen: gestureRef.current && sectionFold.opening.has("projects"),
              onSettled: () => sectionFold.settle("projects"),
            });
          }}
        >
          {PROJECTS.map((group) => (
            <Project
              key={group.root}
              group={group}
              fold={{
                collapsed,
                closing: projectFold.closing,
                opening: projectFold.opening,
                settle: projectFold.settle,
                toggle: (root) => setCollapsed((previous) => {
                  const next = new Set(previous);
                  if (next.has(root)) next.delete(root);
                  else next.add(root);
                  return next;
                }),
              }}
            />
          ))}
        </div>
      )}
      <div className="sidebar-project-tree-header sidebar-chats-header">
        <span className="sidebar-project-tree-title">Chats (0)</span>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
