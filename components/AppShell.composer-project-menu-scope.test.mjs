import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The New Session composer's project menu is the sidebar's project list: the
// folders added to the sidebar (pi-web:added-projects) plus the project the
// composer stands on. It is NOT the shell's whole session-derived root list:
// availableProjectRoots carries every folder that ever held a session, and a
// linked worktree checkout where a session ran is not a project. Listing those
// worktrees as rows made one read as a project — clicking "auto-toc" moved the
// composer into that worktree and the chip's label, which names the repository
// a worktree belongs to, jumped to "sadoyo": the report "if I click the
// auto-toc, it would switch to sadoyo", over a menu of a dozen wt-* rows the
// sidebar never shows.

const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

function memoBlock(source, name) {
  const start = source.indexOf(`const ${name} = useMemo(`);
  assert.ok(start >= 0, `${name} is findable`);
  const end = source.indexOf("\n  );", start);
  assert.ok(end > start, `${name}'s memo closes`);
  return source.slice(start, end + 4);
}

test("the composer's project menu is the sidebar's added projects", () => {
  const block = memoBlock(appShell, "composerProjectOptions");
  assert.ok(block.includes("addedProjectRoots"),
    "folders added with Open Folder stay offered before any session exists (the inert-chip fix)");
  assert.ok(block.includes("composerProjectIdentity.projectRoot"),
    "the project the composer stands on keeps its current-marked row");
  assert.ok(!block.includes("availableProjectRoots"),
    "the menu never takes the session-derived list: every worktree checkout where a session ran is not a sidebar project");
});

test("the added list is the sidebar's own record", () => {
  assert.match(appShell, /const \[addedProjectRoots, setAddedProjectRoots\] = useState<string\[\]>\(\(\) => readAddedProjects\(\)\);/,
    "the menu's list is the same pi-web:added-projects the sidebar groups under");
});
