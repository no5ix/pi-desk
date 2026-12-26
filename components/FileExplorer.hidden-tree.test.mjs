import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), "utf8");
const explorer = await read("components/FileExplorer.tsx");
const shell = await read("components/AppShell.tsx");
const filesMenu = await read("components/FileListProjectMenu.tsx");
const prefs = await read("lib/app-prefs.ts");
const en = await read("lib/i18n/messages/en.ts");
const cn = await read("lib/i18n/messages/zh-CN.ts");
const tw = await read("lib/i18n/messages/zh-TW.ts");
const route = await read("app/api/files/[...path]/route.ts");

await test("the generated-folder menu and preference are removed", () => {
  assert.doesNotMatch(shell, /fileTreeShowGenerated|showGenerated|showHidden=/);
  assert.doesNotMatch(filesMenu, /showGenerated|onToggleGenerated|files\.showGenerated/);
  assert.doesNotMatch(prefs, /fileTreeShowGenerated|file-tree-show-generated/);
  assert.doesNotMatch(en + cn + tw, /files\.showGenerated|files\.hiddenExcluded/);
  assert.doesNotMatch(explorer, /showHidden|files\.hiddenExcluded|variant: "generated"/);
});

await test("outside Git, generated folder names are neither excluded nor dimmed", () => {
  assert.doesNotMatch(route, /hidden === "excluded"/);
  assert.match(explorer, /opacity: hidden \? HIDDEN_ENTRY_OPACITY : 1/);
  assert.match(explorer, /ignored: "files\.hiddenIgnored"/);
});