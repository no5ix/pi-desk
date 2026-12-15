import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { inProcessRunnerDeps } = await jiti.import("./in-process.ts");
const { cacheSessionPath, invalidateSessionPathCache } = await jiti.import("../session-reader.ts");

test("a targeted run whose cached path names a file that never existed answers 'no longer exists' and opens no ghost", async (t) => {
  // A fresh chat caches its assigned path at wrapper registration; pi writes the file only
  // with the first message. If the wrapper idles out unflushed, the cache keeps naming a path
  // that has never existed. Opening that path in pi mints a brand-new session (new id, new
  // timestamp) at the old filename, so the run's id matches neither the target nor the file,
  // the run index files the conversation as run output, and the sidebar hides it — the Send
  // Later chat disappears from the project tree and only its subagents surface. The seam must
  // ask the wrapper registry for the file (the only writer that can create it) and answer
  // "deleted" when there is no wrapper either.
  const dir = mkdtempSync(join(tmpdir(), "pi-web-send-later-ghost-"));
  t.after(() => {
    invalidateSessionPathCache("ghost-target");
    rmSync(dir, { recursive: true, force: true });
  });
  const ghostPath = join(dir, "2026-12-15T04-13-14-562Z_ghost-target.jsonl");
  cacheSessionPath("ghost-target", ghostPath);
  const task = {
    targetSessionId: "ghost-target",
    cwd: dir,
    maxDurationMin: 1,
  };
  await assert.rejects(
    inProcessRunnerDeps.startTargetSession(task),
    /no longer exists/,
  );
  assert.equal(existsSync(ghostPath), false, "the refused run created no session file at the ghost path");
});
