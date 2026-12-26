import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const start = shell.indexOf("const filesProjectMenuRows = useMemo(");
const end = shell.indexOf("\n  );", start);
assert.notEqual(start, -1, "file-list project rows should be defined");
assert.notEqual(end, -1, "file-list project rows should have a clear boundary");
const rows = shell.slice(start, end + "\n  );".length);

await test("file-list Projects submenu uses only the left sidebar project roots", () => {
  assert.match(rows, /availableProjectRoots\.map\(/);
  assert.match(rows, /getProjectDisplayName\(root, availableProjectRoots\)/);
  assert.doesNotMatch(rows, /addedProjectRoots|panelCwd|projectMenuRoots|mergeProjectRoots|recentExternalFolders|worktree/i);
});

await test("file-list menu receives the sidebar-only project rows", () => {
  assert.match(shell, /<FileListProjectMenu[\s\S]*?projectRows=\{filesProjectMenuRows\}/);
});
