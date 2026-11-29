import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The sidebar hands the shell its project roots for the shell's own pickers,
// and the shell keeps them in state. Keyed on the project list the sidebar
// rebuilds on every render (grouping, archiving and pinning are plain
// derivations), that report fired after every shell render, the shell's state
// update re-rendered the sidebar, and the report came back: React's "Maximum
// update depth exceeded", measured at one report per shell render in a
// 15-second window. The report is keyed on a content-stable list instead, and
// the shell keeps its own content compare, so neither side feeds the other.

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const sidebar = readFileSync(join(root, "components/SessionSidebar.tsx"), "utf8");
const appShell = readFileSync(join(root, "components/AppShell.tsx"), "utf8");

test("the sidebar reports a content-stable list of project roots", () => {
  assert.match(
    sidebar,
    /const activeProjectRoots = useStableList\(activeProjects\.map\(\(group\) => group\.projectRoot\)\);/,
    "the reported roots keep one reference while their content is unchanged",
  );
  assert.match(
    sidebar,
    /useEffect\(\(\) => \{\s*onProjectsChange\?\.\(activeProjectRoots\);\s*\}, \[activeProjectRoots, onProjectsChange\]\);/,
    "the report effect is keyed on the stable roots, so it fires when the projects change",
  );
  assert.doesNotMatch(
    sidebar,
    /\}, \[activeProjects, onProjectsChange\]\);/,
    "never key the report on the project list rebuilt every render",
  );
  assert.match(sidebar, /import \{ useStableList \} from "@\/hooks\/useStableList";/);
});

test("the shell compares the reported roots by content", () => {
  assert.match(
    appShell,
    /setAvailableProjectRoots\(\(previous\) => \(\s*previous\.length === projectRoots\.length && previous\.every\(\(root, index\) => root === projectRoots\[index\]\)\s*\? previous\s*: projectRoots\s*\)\);/,
    "the same projects are no news: the previous array is returned, so no render is scheduled",
  );
  assert.match(
    appShell,
    /const handleProjectsChange = useCallback\(\(projectRoots: string\[\]\) => \{[\s\S]*?\}, \[\]\);/,
    "the callback stays stable, so the sidebar's report effect is not re-armed by it",
  );
});
