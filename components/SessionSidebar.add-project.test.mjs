import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The sidebar's "+" opens the app's folder window (browser) or the native panel
// (desktop) and ends in activateProject. That handler used to only un-archive the
// root and move the composer's cwd: a folder with no conversations produces no
// project group (the tree is derived from the sessions on disk), so the report was
// "I add a project and nothing shows up". The picked root is now recorded in the
// sidebar's own store and the tree lists sessionless added roots as projects, so
// the project shows up in the tree and in every picker that mirrors it.

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const sidebar = readFileSync(join(root, "components/SessionSidebar.tsx"), "utf8");

test("activating a project records its root in the sidebar's added store", () => {
  assert.match(
    sidebar,
    /const activateProject = useCallback\(\(cwd: string\) => \{\s*const root = projectRootFor\(cwd\) \?\? cwd;\s*addSidebarProjectRoot\(root\);\s*restoreProjectRoot\(root\);\s*setSelectedCwd\(cwd\);\s*\}, \[projectRootFor\]\);/,
    "the pick is recorded and un-archived, then taken as the effective cwd",
  );
});

test("the project tree includes the added roots no session covers", () => {
  assert.match(
    sidebar,
    /const allProjects = useMemo\(\s*\(\) => withSidebarAddedGroups\(\s*groupByProject\(projectSessions, \{ runningIds: liveSessionIds, unreadIds: unreadSessionIds \}\),\s*sidebarAddedRoots,\s*\),\s*\[projectSessions, liveSessionIds, unreadSessionIds, sidebarAddedRoots\],\n\s*\);/,
    "added roots join the groups, and the store is a dependency of the memo",
  );
  assert.match(
    sidebar,
    /const sidebarAddedRoots = useSidebarAddedProjects\(\);/,
    "the tree reads the sidebar's own store (not the shell's panel list)",
  );
});

test("the native pick validates through the same probe as the browser window and says so on refusal", () => {
  assert.match(
    sidebar,
    /const picked = await chooseProjectDirectory\(pickedFolder\);\s*if \(picked\.status === "picked"\) \{\s*activateProject\(picked\.cwd\);\s*\} else \{\s*appNotify\.error\(\{ message: picked\.reason \}\);\s*\}/,
    "the native panel's path is validated (grant + TCC refusals) before it is adopted",
  );
  assert.match(
    sidebar,
    /console\.error\("Failed to select project folder:", error\);\s*appNotify\.error\(\{ message: errorMessage\(error\) \}\);/,
    "a failed native pick is said, not swallowed in the console",
  );
});

test("the browser path keeps its in-window refusal", () => {
  assert.match(
    sidebar,
    /const picked = await chooseProjectDirectory\(cwd\);\s*if \(picked\.status === "picked"\) \{[\s\S]*?activateProject\(picked\.cwd\);/,
    "the window's Select-this-folder still validates before adopting",
  );
});
