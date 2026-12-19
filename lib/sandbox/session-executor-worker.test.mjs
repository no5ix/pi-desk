import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";

const WORKER = fileURLToPath(new URL("./session-executor-worker.mjs", import.meta.url));
const children = new Set();
const directories = new Set();

function startExecutor(cwd) {
  const child = spawn(process.execPath, [WORKER], {
    cwd,
    env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: cwd, TMPDIR: cwd },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  let buffer = "";
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const response = JSON.parse(line);
      const resolve = pending.get(response.id);
      if (resolve) {
        pending.delete(response.id);
        resolve(response);
      }
    }
  });
  return {
    child,
    request(operation, params) {
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("executor test request timed out"));
        }, 5000);
        pending.set(id, (response) => {
          clearTimeout(timer);
          resolve(response);
        });
        child.stdin.write(JSON.stringify({ id, operation, params, cwd }) + "\n");
      });
    },
  };
}

afterEach(() => {
  for (const child of children) {
    try { child.kill("SIGKILL"); } catch {}
  }
  children.clear();
  for (const directory of directories) {
    try { rmSync(directory, { recursive: true, force: true }); } catch {}
  }
  directories.clear();
});

test("persistent session executor handles read/write/edit/search/list requests", async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "pi-session-executor-"));
  directories.add(cwd);
  mkdirSync(path.join(cwd, "src"));
  writeFileSync(path.join(cwd, "src", "sample.ts"), "alpha\nbeta\n");
  const executor = startExecutor(cwd);

  const write = await executor.request("write", { path: "notes.txt", content: "first\nsecond\n" });
  assert.match(write.result, /Successfully wrote/);
  assert.equal(readFileSync(path.join(cwd, "notes.txt"), "utf8"), "first\nsecond\n");

  const read = await executor.request("read", { path: "notes.txt", offset: 2, limit: 1 });
  assert.match(read.result, /second/);
  assert.doesNotMatch(read.result, /first/);

  const edit = await executor.request("edit", { path: "notes.txt", oldText: "second", newText: "updated" });
  assert.match(edit.result, /Successfully edited/);
  assert.equal(readFileSync(path.join(cwd, "notes.txt"), "utf8"), "first\nupdated\n");

  const grep = await executor.request("grep", { pattern: "beta", path: "src" });
  assert.match(grep.result, /sample\.ts:2:beta/);

  const find = await executor.request("find", { pattern: "*.ts", path: "src" });
  assert.match(find.result, /sample\.ts/);

  const list = await executor.request("ls", { path: "src" });
  assert.match(list.result, /sample\.ts/);

  const ambiguousEdit = await executor.request("edit", { path: "src/sample.ts", oldText: "a", newText: "x" });
  assert.match(ambiguousEdit.error, /more than once/);
});
