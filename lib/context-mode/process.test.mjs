import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const load = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });

test("Context Mode refuses an approval after its owning session has been replaced", async () => {
  const { runContextModeProcess } = await load.import("./process.mjs");
  const root = mkdtempSync(join(tmpdir(), "pi-desk-context-mode-process-"));
  const tempDir = join(root, "private");
  mkdirSync(tempDir, { mode: 0o700 });
  let activeSession = { tempDir };
  let executions = 0;
  const registry = {
    getSession: () => activeSession,
    getSessionWritableRoots: () => [root],
    async runBash() {
      executions += 1;
      return { exitCode: 0 };
    },
    async runApprovedBash() {
      executions += 1;
      return { exitCode: 0 };
    },
  };

  try {
    await assert.rejects(
      runContextModeProcess({
        registry,
        sessionId: "context-mode-session",
        workspaceRoot: root,
        request: {
          argv: ["/bin/bash", "-lc", "touch /outside-of-the-session/target.txt"],
          cwd: root,
          env: {},
          operation: {
            tool: "ctx_execute",
            language: "shell",
            code: "touch /outside-of-the-session/target.txt",
          },
        },
        requestSentinelApproval: async () => {
          activeSession = { tempDir };
          return { decision: "approve", reason: "review completed", requestId: "stale-context-mode-approval" };
        },
      }),
      /owning session changed during Sentinel review/,
    );
    assert.equal(executions, 0, "a stale approval must never start a host or session process");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
