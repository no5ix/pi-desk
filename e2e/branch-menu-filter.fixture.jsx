import { createRoot } from "react-dom/client";
import { useState } from "react";
import { ProjectContextMenuPanel } from "@/components/ProjectContextMenu.tsx";

/**
 * The composer branch chip's branch page, in a real browser, with a long list.
 *
 * A project can carry forty branches. The page gained a filter box above the
 * list; a branch that lives in a worktree is a row that opens that folder; and
 * the rest of the list is a tree of the prefix each name carries, with an arrow
 * that folds a group. All three are behaviour you can only drive in a browser
 * (typing narrows, Escape closes, the arrow folds, a group's leaves come back),
 * so they are driven here with the real CSS.
 *
 * `?short=1` serves a three-branch project: the box must be absent, so the check
 * cannot pass by always having a box.
 */
const TRANSLATED = {
  "sidebar.switchBranch": "Switch branch",
  "sidebar.fetchBranches": "Fetch from remote",
  "sidebar.fetchingBranches": "Fetching…",
  "sidebar.remoteBranchTag": "remote",
  "sidebar.worktrees": "Worktrees…",
  "sidebar.noOtherBranches": "No other branches",
  "sidebar.checkOutBranchTitle": "Check out {branch} in this checkout",
  "sidebar.switchBranchTitle": "Check out {branch} in the current checkout",
  "sidebar.branchRemoteTitle": "Remote branch — checking it out creates a local tracking branch",
  "sidebar.currentBranchTitle": "This folder is on {branch}",
  "sidebar.currentWorktreeBranchTitle": "This worktree is on {branch}",
  "sidebar.mainCheckoutBranchTitle": "{branch} is checked out in the project's own folder — work there",
  "sidebar.openWorktreeForBranchTitle": "{branch} is checked out in a worktree — work in that folder",
  "sidebar.worktreeFromBranchTitle": "New worktree from {branch}",
  "sidebar.removeBranchWorktreeTitle": "Remove {branch}'s worktree checkout and move its folder to the Trash; the branch is kept",
  "sidebar.confirmRemoveBranchWorktreeTitle": "Confirm: remove {branch}'s worktree checkout and its folder",
  "sidebar.removingBranchWorktreeTitle": "Removing {branch}'s worktree checkout…",
  "sidebar.forceRemoveBranchWorktreeTitle": "This checkout has changes or submodules — press to force-remove {branch}'s checkout and send its folder to the Trash",
  "sidebar.noBranchWorktreeTitle": "This branch has no worktree checkout to remove",
  "sidebar.confirmRemoveWorktree": "Remove this worktree checkout?",
  "sidebar.forceRemoveCheckout": "Has changes or submodules. Force remove checkout?",
  "sidebar.force": "Force",
  "sidebar.cancel": "Cancel",
  "sidebar.branchInWorktreeTitle": "{branch} is already checked out in another worktree — open that worktree",
  "sidebar.removeWorktreeTitle": "Remove the worktree checkout at {path}",
  "sidebar.branchGroupExpand": "Expand the {group} branches",
  "sidebar.branchGroupCollapse": "Collapse the {group} branches",
  "sidebar.branchGroupCount": "{count} branches",
  "sidebar.worktreeTag": "worktree",
  "sidebar.filterBranches": "Filter branches",
  "sidebar.filterBranchesTitle": "Type to narrow the list",
  "sidebar.noBranchMatches": "No branch matches “{query}”",
  "sidebar.moreActions": "More actions",
  "sidebar.currentWorktreeTitle": "In {path}",
};
const t = (key, params) => {
  const text = TRANSLATED[key] ?? key;
  if (!params) return text;
  return Object.entries(params).reduce(
    (acc, [name, value]) => acc.replace(new RegExp(`\\{${name}\\}`, "g"), String(value)),
    text,
  );
};

const LONG = {
  root: "/repo",
  projectRoot: "/repo",
  isGit: true,
  branches: [
    "main",
    "fix/a",
    "fix/b",
    "fix/c",
    "claude/settings-layout-review-8265af",
    "feat/x",
    "release/1.0",
    "probe",
    "bak/4old",
  ],
  remoteBranches: ["origin/main", "origin/claude/settings-x", "origin/HEAD"],
  worktrees: [
    { path: "/repo", branch: "main", isMain: true },
    { path: "/repo-worktrees/feat-x", branch: "feat/x", isMain: false },
  ],
  loaded: true,
};

const SHORT = {
  root: "/repo",
  projectRoot: "/repo",
  isGit: true,
  branches: ["main", "fix/a", "feat/x"],
  remoteBranches: [],
  worktrees: [
    { path: "/repo", branch: "main", isMain: true },
    { path: "/repo-worktrees/feat-x", branch: "feat/x", isMain: false },
  ],
  loaded: true,
};

export function renderFixture(root, { short = false } = {}) {
  const calls = [];
  window.__calls = calls;
  createRoot(root).render(<Fixture short={short} calls={calls} />);
}

/**
 * The chip's own half of the removal: one slot in three states, owned above the panel
 * (`hooks/useProjectWorktreeActions.ts`) — the trash asks, the tick answers, the disc
 * works. The fixture is that owner for these clicks, and it hands the completion to the
 * test (`__finishRemoval`) so the running state is measured, not raced.
 */
function Fixture({ short, calls }) {
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [worktreeBusy, setWorktreeBusy] = useState(false);
  return (
    <ProjectContextMenuPanel
      menuRef={{ current: null }}
      projectRoot="/repo"
      pos={{ top: 8, left: 8 }}
      anchor={null}
      view="branches"
      branchMenu={short ? SHORT : LONG}
      selectedCwd="/repo-worktrees/feat-x"
      canReveal={false}
      revealLabel="Reveal"
      projectRevealError={null}
      confirmRemove={confirmRemove}
      worktreeBusy={worktreeBusy}
      t={t}
      onSwitchBranch={(branch) => calls.push(["switch", branch])}
      onCreateWorktreeFromBranch={(branch) => calls.push(["worktree", branch])}
      onRequestRemove={(path) => {
        calls.push(["remove", path]);
        setConfirmRemove({ path, force: false });
      }}
      onConfirmRemove={(removal) => {
        calls.push(["confirm", removal.path, removal.force]);
        if (!removal.force) {
          // The chip's hook asks git first, without force. For a checkout with changes or
          // submodules git refuses, and the answer is the question mark in the same slot.
          setConfirmRemove({ path: removal.path, force: true });
          return;
        }
        // The force press runs the removal; the fixture hands the completion to the test, so
        // the running state is measured and not raced.
        setWorktreeBusy(true);
        window.__finishRemoval = () => {
          setWorktreeBusy(false);
          setConfirmRemove(null);
        };
      }}
      onFetch={() => calls.push(["fetch"])}
      onReveal={() => {}}
      onArchive={() => {}}
      onRestore={() => {}}
      onClose={() => calls.push(["close"])}
    />
  );
}

const mount = typeof document !== "undefined" ? document.getElementById("root") : null;
if (mount) {
  renderFixture(mount, { short: new URL(location.href).searchParams.get("short") === "1" });
}
