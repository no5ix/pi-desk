import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), "utf8");
const menu = await read("components/FileListProjectMenu.tsx");
const shell = await read("components/AppShell.tsx");

await test("recent folders include folders that are also saved projects", () => {
  assert.match(menu, /const visibleRecents = useMemo\(\s*\(\) => recentFolders\.slice\(0, RECENT_EXTERNAL_FOLDER_MAX\)/);
  assert.doesNotMatch(menu, /projectRootSet|externalHidden/);
});

await test("recent folders refresh whenever the menu is opened again", () => {
  assert.match(menu, /open: boolean;/);
  assert.match(menu, /if \(open\) setRecentFolders\(readRecentExternalFolders\(\)\);/);
  assert.match(menu, /\}, \[open\]\);/);
  assert.match(shell, /<FileListProjectMenu[\s\S]*?open=\{filesProjectMenu\.open\}/);
});
