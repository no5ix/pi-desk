import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ProjectContextMenuPanel } from "@/components/ProjectContextMenu.tsx";

/**
 * The create-worktree transition, in a real browser.
 *
 * Clicking the create-worktree icon on a branch row swapped the branch list for the
 * new-worktree form in one frame: the list vanished and the form appeared. The request is the
 * background task card's navigation (the `.bg-tasks-pages` shape of
 * components/BackgroundTasksPanel.tsx): the opened page slides in from the right, the list
 * slides out to the left, inside one clipping box, and the list page keeps the panel's size
 * for the way back. e2e/worktree-form-slide.mjs mounts the real panel, clicks the real icon,
 * and samples every frame of the transition.
 */
const t = (key, params) => (params ? `${key}(${Object.values(params).join(",")})` : key);

const ROOT = "/repo";
// `?long=1` puts the list past the panel's cap, the shape the scrollbar question is asked
// against: forty names, a page that must scroll.
const LONG = new URL(window.location.href).searchParams.get("long") === "1";
// Flat names (no slash): the panel groups branches by prefix and collapses a big group,
// and a collapsed header is 26px, not forty rows.
const MANY = Array.from({ length: 40 }, (_, index) => `long-list-${String(index).padStart(2, "0")}`);
const LOADED = {
  root: ROOT,
  isGit: true,
  branches: LONG ? ["main", "fix/first-click-delayed-scroll"] : ["main", "fix/first-click-delayed-scroll", "fix/heading-scroll-offset"],
  remoteBranches: LONG ? MANY : ["claude/revert-readme-video-intro", "claude/github-readme-video-intro-303e64"],
  worktrees: [{ path: ROOT, branch: "main", isMain: true }],
  loaded: true,
};

function Panel() {
  const [view, setView] = useState("branches");
  const [newBranch, setNewBranch] = useState("");
  const [baseBranch, setBaseBranch] = useState(null);
  const menuRef = useRef(null);
  return (
    <div style={{ padding: 12 }} data-long={String(LONG)} data-rows={String(LOADED.remoteBranches.length)}>
      <ProjectContextMenuPanel
        menuRef={menuRef}
        projectRoot={ROOT}
        pos={{ top: 120, left: 16 }}
        anchor={{ top: 40, bottom: 44, right: 120 }}
        view={view}
        branchMenu={LOADED}
        selectedCwd={ROOT}
        newBranch={newBranch}
        worktreeBaseBranch={baseBranch}
        canReveal={false}
        revealLabel="Reveal"
        projectRevealError={null}
        t={t}
        onSwitchBranch={() => {}}
        onFetch={() => {}}
        onCreateWorktreeFromBranch={(branch) => {
          // ComposerBranchMenu.openWorktreeForm: clear the draft, take the base branch,
          // open the form page. The panel stays mounted — the pages slide, the menu does not.
          setNewBranch("");
          setBaseBranch(branch || null);
          setView("new-worktree");
        }}
        onNewBranchChange={setNewBranch}
        onCreateWorktree={() => {}}
        onClose={() => setView("branches")}
        onReveal={() => {}}
        onArchive={() => {}}
        onRestore={() => {}}
      />
    </div>
  );
}

export function renderFixture(root) {
  createRoot(root).render(<Panel />);
}

const mount = typeof document !== "undefined" ? document.getElementById("root") : null;
if (mount) renderFixture(mount);
