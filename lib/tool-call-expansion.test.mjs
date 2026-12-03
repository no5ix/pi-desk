import assert from "node:assert/strict";
import test from "node:test";

import {
  clearExpandedToolCalls,
  isToolCallExpanded,
  setToolCallExpanded,
} from "./tool-call-expansion.ts";

test("remembers expanded tool calls across remounts by toolCallId", () => {
  clearExpandedToolCalls();
  assert.equal(isToolCallExpanded("call_1"), false);

  setToolCallExpanded("call_1", true);
  assert.equal(isToolCallExpanded("call_1"), true);
  assert.equal(isToolCallExpanded("call_2"), false);

  setToolCallExpanded("call_1", false);
  assert.equal(isToolCallExpanded("call_1"), false);
});

test("ignores tool calls without an id", () => {
  clearExpandedToolCalls();
  setToolCallExpanded(undefined, true);
  assert.equal(isToolCallExpanded(undefined), false);
});


test("bounds remembered expansion state and refreshes recently used entries", async () => {
  const { MAX_REMEMBERED_EXPANDED_TOOL_CALLS } = await import("./tool-call-expansion.ts");
  clearExpandedToolCalls();
  for (let i = 0; i < MAX_REMEMBERED_EXPANDED_TOOL_CALLS; i += 1) {
    setToolCallExpanded(`call_${i}`, true);
  }
  assert.equal(isToolCallExpanded("call_0"), true);
  setToolCallExpanded("overflow", true);
  assert.equal(isToolCallExpanded("call_0"), true, "a recently accessed expansion stays in the LRU");
  assert.equal(isToolCallExpanded("call_1"), false, "the least recently used expansion is evicted");
  assert.equal(isToolCallExpanded("overflow"), true);
  clearExpandedToolCalls();
});
