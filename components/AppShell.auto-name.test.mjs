import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
const catalogHelpers = fs.readFileSync(new URL("./session-catalog-helpers.ts", import.meta.url), "utf8");

test("压缩后的会话仍可根据持久化消息数生成标题", () => {
  assert.match(
    source,
    /\(sessionStats\?\.userMessages \?\? 0\) > 0 \|\| selectedSession\.messageCount > 0/,
  );
});

test("尚未落盘的会话不会触发依赖 JSONL 的自动命名", () => {
  assert.match(
    source,
    /const nameDisabled = !selectedSession \|\| selectedSession\.transient \|\| !hasMessages/,
  );
});

test("会话落盘后会用服务端记录清除临时状态", () => {
  // The merge lives in the shared catalog helper (a plain spread can never clear a
  // key the refreshed row omits): the flushed listing carries transient: false, and
  // the helper keeps the optimistic row only while the scan is empty.
  assert.match(source, /mergeCatalogRow\(prev, full\)/);
  assert.match(catalogHelpers, /const hasProvisionalTitle = Boolean\(\s*current\.transient/);
  assert.match(catalogHelpers, /transient: true,/);
  assert.match(source, /if \(selectedSession\) hydrateSelectedSession\(selectedSession\.id\)/);
});
