import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const start = shell.indexOf("const composerProjectOptions = useMemo(");
const end = shell.indexOf("\n  // The composer's project picker lists PROJECT ROOTS", start);
assert.notEqual(start, -1, "composer project options should be defined");
assert.notEqual(end, -1, "composer project options block should have a clear boundary");
const options = shell.slice(start, end);

await test("New Session project picker uses only the sidebar's project roots", () => {
  assert.match(options, /merged:\s*availableProjectRoots/);
  assert.match(options, /sidebarRoots:\s*availableProjectRoots/);
  assert.doesNotMatch(options, /addedProjectRoots|panelCwd|filterAddedProjectRoots/);
});
