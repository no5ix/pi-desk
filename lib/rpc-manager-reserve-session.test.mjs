// A new session opened for a cwd that never had one must not die on the missing sessions
// directory. reserveRpcSession writes Pi's header file directly: SessionManager.create() only
// computes the path, and Pi creates the directory at its first append/flush. With no tool/model/
// thinking selection to append first, the direct write hit ENOENT on the directory name - the
// composer of a fresh worktree showed "ENOENT: no such file or directory, open ... .jsonl".
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { reserveRpcSession } = await jiti.import("./rpc-manager.ts");

function freshDirs(t) {
  const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-reserve-agent-")));
  const projectDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-reserve-cwd-")));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });
  return { agentDir, projectDir };
}

function entriesOf(sessionFile) {
  return readFileSync(sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

test("the reservation creates the sessions directory for a cwd that never had one", async (t) => {
  const { agentDir, projectDir } = freshDirs(t);
  const reserved = await reserveRpcSession(projectDir);
  assert.ok(reserved.sessionId);
  assert.ok(existsSync(reserved.sessionFile), "the reserved transcript is on disk");
  const entries = entriesOf(reserved.sessionFile);
  assert.equal(entries[0].type, "session");
  assert.equal(entries[0].id, reserved.sessionId);
  assert.equal(entries[0].cwd, projectDir);
  const sessionsRoot = join(agentDir, "sessions");
  assert.ok(reserved.sessionFile.startsWith(sessionsRoot + "/"), `${reserved.sessionFile} under ${sessionsRoot}`);
});

test("a tool selection appended by the reservation lands in the reserved file", async (t) => {
  const { projectDir } = freshDirs(t);
  const reserved = await reserveRpcSession(projectDir, { toolNames: ["read"] });
  const entries = entriesOf(reserved.sessionFile);
  assert.equal(entries[0].type, "session");
  assert.ok(
    entries.some((entry) => entry.type === "custom" && entry.customType === "pi-web:tool-selection"),
    "the tool-selection entry survived the direct write",
  );
});
