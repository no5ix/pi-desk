import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The New Session composer's project menu is the sidebar's project list: the
// projects the sidebar shows (its reported groups — worktrees folded into
// their repository) plus the project the composer stands on, plus the folders
// added with Open Folder that are projects in their own right. The added list
// is stored raw, and an adopted folder can be a linked checkout
// (<repo>-worktrees/<dir>): listed raw, the menu read "so many worktrees",
// and the row's click moved the composer into a checkout the reader did not
// name — the report "in the project picker, if I click the auto-toc, it would
// switch to sadoyo". The shell folds added checkouts with the same rule the
// sidebar folds groups.

const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

function memoBlock(source, name) {
  const start = source.indexOf(`const ${name} = useMemo(`);
  assert.ok(start >= 0, `${name} is findable`);
  const end = source.indexOf("\n  );", start);
  assert.ok(end > start, `${name}'s memo closes`);
  return source.slice(start, end + 4);
}

test("the composer's project menu is the sidebar's projects", () => {
  const block = memoBlock(appShell, "composerProjectOptions");
  assert.ok(block.includes("availableProjectRoots"),
    "the menu takes the projects the sidebar reports — the list the user calls the sidebar's projects");
  assert.ok(block.includes("composerProjectIdentity.projectRoot"),
    "the project the composer stands on keeps its current-marked row");
  assert.ok(!/addedProjectRoots|panelCwd|filterAddedProjectRoots/.test(block),
    "no raw added list and no panel folder in the menu: the sidebar reports the projects, so a <repo>-worktrees checkout is not a project row");
});

test("the added list is the sidebar's own record", () => {
  assert.match(appShell, /const \[addedProjectRoots, setAddedProjectRoots\] = useState<string\[\]>\(\(\) => readAddedProjects\(\)\);/,
    "the menu's added half is the same pi-web:added-projects the shell persists for Open Folder");
});
