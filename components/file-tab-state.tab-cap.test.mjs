import assert from "node:assert/strict";
import test from "node:test";

import { openFileTab, MAX_LIVE_EDITOR_TABS } from "./file-tab-state.ts";

/**
 * The live bound on the panel's editors.
 *
 * `lib/panel-workspace.ts` caps what a **reload restores** (60). Nothing capped what
 * was open right now, so a day of clicking through a large tree grew the strip, the
 * parked text and Monaco's live models together — the model registry's closer is the
 * tab list, so every tab that stays open keeps a document. The bound lives where the
 * list is written, in the one function every opener goes through.
 *
 * Two things it must never do: take the tab the reader just opened, and take a tab
 * with unsaved words. A tab with a draft is the reader's typing, and closing it to
 * make room is data loss nobody asked for.
 */
const open = (tabs, index) => openFileTab(tabs, {
  fileName: `file-${index}.ts`,
  filePath: `/repo/file-${index}.ts`,
  tabId: `file:/repo/file-${index}.ts`,
});

const editorIds = (tabs) => tabs.filter((tab) => !tab.kind).map((tab) => tab.id);

test("the strip stops growing at the bound, and the newest tab is kept", () => {
  let tabs = [];
  for (let i = 0; i < MAX_LIVE_EDITOR_TABS + 20; i += 1) tabs = open(tabs, i);
  assert.ok(editorIds(tabs).length <= MAX_LIVE_EDITOR_TABS,
    `${editorIds(tabs).length} editors live, the bound is ${MAX_LIVE_EDITOR_TABS}`);
  const last = `file:/repo/file-${MAX_LIVE_EDITOR_TABS + 19}.ts`;
  assert.ok(tabs.some((tab) => tab.id === last), "the tab the reader just opened is never the one dropped");
  assert.ok(!tabs.some((tab) => tab.id === "file:/repo/file-0.ts"), "the oldest clean editor is what goes");
});

test("a tab with unsaved words is never closed to make room", () => {
  let tabs = [];
  for (let i = 0; i < MAX_LIVE_EDITOR_TABS; i += 1) tabs = open(tabs, i);
  const dirty = tabs.map((tab, index) => (index === 0 ? { ...tab, dirty: true, draft: "typed" } : tab));
  const next = open(dirty, MAX_LIVE_EDITOR_TABS);
  assert.ok(next.some((tab) => tab.id === "file:/repo/file-0.ts"),
    "the oldest tab is dirty, so the list goes over the cap by design: the bound is a memory rule, not a licence to discard a buffer");
  assert.equal(next.find((tab) => tab.id === "file:/repo/file-0.ts")?.dirty, true);
});

test("a draft alone protects a tab, and a clean tab beside it goes first", () => {
  let tabs = [];
  for (let i = 0; i < MAX_LIVE_EDITOR_TABS; i += 1) tabs = open(tabs, i);
  const withDraft = tabs.map((tab, index) => (index === 0 ? { ...tab, draft: "typing" } : tab));
  const next = open(withDraft, MAX_LIVE_EDITOR_TABS);
  assert.ok(next.some((tab) => tab.id === "file:/repo/file-0.ts"), "a tab holding the reader's typing survives");
  assert.ok(!next.some((tab) => tab.id === "file:/repo/file-1.ts"), "the first clean tab is the one taken");
});

test("a shell, an artifact, a Git view and a chat are not editors, and are not taken", () => {
  const others = [
    { id: "terminal:/repo", label: "shell", filePath: "/repo", kind: "terminal" },
    { id: "git:/repo", label: "Git", filePath: "/repo", kind: "git" },
    { id: "artifact:s", label: "artifact", filePath: "/repo/a.ts", kind: "artifact" },
  ];
  let tabs = [...others];
  for (let i = 0; i < MAX_LIVE_EDITOR_TABS + 10; i += 1) tabs = open(tabs, i);
  for (const tab of others) assert.ok(tabs.some((live) => live.id === tab.id), `${tab.kind} is not an editor`);
  assert.ok(editorIds(tabs).length <= MAX_LIVE_EDITOR_TABS);
});

test("re-opening a tab the panel already has evicts nothing", () => {
  let tabs = [];
  for (let i = 0; i < MAX_LIVE_EDITOR_TABS - 1; i += 1) tabs = open(tabs, i);
  const full = open(tabs, MAX_LIVE_EDITOR_TABS - 1);
  const same = openFileTab(full, {
    fileName: `file-${MAX_LIVE_EDITOR_TABS - 1}.ts`,
    filePath: `/repo/file-${MAX_LIVE_EDITOR_TABS - 1}.ts`,
    tabId: `file:/repo/file-${MAX_LIVE_EDITOR_TABS - 1}.ts`,
    modeHint: "diff",
    diffCommitSha: "abc123",
  });
  assert.equal(same.length, full.length, "the tab is the tab the reader has");
  assert.equal(same[same.length - 1].diffCommitSha, "abc123");
});

test("the bound is above the record's cap, so a tab the panel would restore is never the one dropped", async () => {
  const { MAX_PANEL_FILE_TABS } = await import("../lib/panel-workspace.ts");
  assert.ok(MAX_LIVE_EDITOR_TABS > MAX_PANEL_FILE_TABS,
    `${MAX_LIVE_EDITOR_TABS} live against ${MAX_PANEL_FILE_TABS} restored: the live bound must not discard a document a reload brings back`);
});
