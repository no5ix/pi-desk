import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBashCommand } from "./sentinel-command-analysis.mjs";

const cwd = "/tmp/pi-workspace";

test("ordinary workspace commands remain sandboxed", () => {
  const result = analyzeBashCommand({ command: "git status", cwd });
  assert.equal(result.requiresSentinel, false);
  assert.equal(result.complete, true);
});

test("script and build runners require Sentinel to inspect nested effects", () => {
  for (const command of ["npm run build", "pnpm install", "make build", "bash ./build.sh", "python3 ./tools/build.py", "source ./env.sh"]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, true, command);
    assert.equal(result.complete, false, command);
  }
});

test("explicit session writable roots do not trigger Sentinel", () => {
  const result = analyzeBashCommand({
    command: "touch /tmp/allowed/output.txt",
    cwd,
    workspaceRoots: [cwd, "/tmp/allowed"],
  });
  assert.equal(result.requiresSentinel, false);
});

test("absolute paths outside the workspace require Sentinel", () => {
  const result = analyzeBashCommand({ command: "cat /etc/hosts", cwd });
  assert.equal(result.requiresSentinel, true);
  assert.ok(result.reasons.some((reason) => reason.includes("/etc/hosts")));
});

test("relative traversal outside the workspace requires Sentinel", () => {
  const result = analyzeBashCommand({ command: "cat ../../secrets.txt", cwd });
  assert.equal(result.requiresSentinel, true);
});

test("dynamic and compound shell syntax is never silently classified as safe", () => {
  for (const command of ["cat $CONFIG", "echo $(pwd)", "printf x; touch /tmp/out", "cat `printf /etc/passwd`"]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, true, command);
    assert.equal(result.complete, false, command);
  }
});

test("paths embedded in quoted interpreter source require Sentinel", () => {
  const result = analyzeBashCommand({ command: "python -c \"open('/etc/passwd').read()\"", cwd });
  assert.equal(result.requiresSentinel, true);
  assert.ok(result.paths.includes("/etc/passwd"));
});

test("URLs do not become local absolute-path requests", () => {
  const result = analyzeBashCommand({ command: "curl https://example.com/path", cwd });
  assert.equal(result.requiresSentinel, false);
});
