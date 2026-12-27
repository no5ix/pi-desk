import assert from "node:assert/strict";
import test from "node:test";

test("history diagnostics are opt-in and omit transcript content", async () => {
  const { emitHistoryPaginationDiagnostic } = await import("./history-pagination-diagnostics.ts");
  const originalWindow = globalThis.window;
  const logs = [];
  const originalDebug = console.debug;
  globalThis.window = { sessionStorage: { getItem: (key) => key === "pi-desk:history-debug" ? "1" : null } };
  console.debug = (...args) => logs.push(args);
  try {
    emitHistoryPaginationDiagnostic({ phase: "request-settled", sessionId: "s", leafId: "l", requestId: 2, cursor: "e100", outcome: "loaded", progress: true, returnedCount: 50, nextCursor: "e50", elapsedMs: 123 });
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], "[pi-desk:history]");
    assert.equal(logs[0][1].returnedCount, 50);
    assert.equal("messages" in logs[0][1], false);
  } finally {
    console.debug = originalDebug;
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
  }
});

test("history diagnostics are silent unless enabled", async () => {
  const { emitHistoryPaginationDiagnostic } = await import("./history-pagination-diagnostics.ts");
  const originalWindow = globalThis.window;
  const logs = [];
  const originalDebug = console.debug;
  globalThis.window = { sessionStorage: { getItem: () => null } };
  console.debug = (...args) => logs.push(args);
  try {
    emitHistoryPaginationDiagnostic({ phase: "request-start", sessionId: "s", leafId: null, requestId: 1, cursor: "e1" });
    assert.equal(logs.length, 0);
  } finally {
    console.debug = originalDebug;
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
  }
});
