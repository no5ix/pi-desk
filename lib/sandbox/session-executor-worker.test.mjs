import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("persistent executor serves the SDK's delegated filesystem operations", async () => {
  const cwd = fsMkdtemp();
  directories.add(cwd);
  mkdirSync(path.join(cwd, "src"));
  writeFileSync(path.join(cwd, "src", "sample.ts"), "alpha\nbeta\n");
  const executor = startExecutor(cwd);

  await executor.request("mkdir", { path: path.join(cwd, "generated") });
  const write = await executor.request("write-file", { path: path.join(cwd, "generated", "notes.txt"), content: "first\nsecond\n" });
  assert.equal(write.result, "ok");
  assert.equal(readFileSync(path.join(cwd, "generated", "notes.txt"), "utf8"), "first\nsecond\n");

  const read = await executor.request("read-buffer", { path: path.join(cwd, "generated", "notes.txt") });
  assert.equal(Buffer.from(read.result, "base64").toString("utf8"), "first\nsecond\n");
  const chunk = await executor.request("read-chunk", { path: path.join(cwd, "generated", "notes.txt"), offset: 0, length: 5 });
  assert.equal(Buffer.from(JSON.parse(chunk.result).data, "base64").toString("utf8"), "first");

  const access = await executor.request("access", { path: path.join(cwd, "generated", "notes.txt"), mode: "readwrite" });
  assert.equal(access.result, "ok");

  const exists = await executor.request("exists", { path: path.join(cwd, "src") });
  assert.equal(exists.result, "true");

  const stat = await executor.request("stat", { path: path.join(cwd, "src") });
  assert.equal(JSON.parse(stat.result).isDirectory, true);

  const readdir = await executor.request("readdir", { path: path.join(cwd, "src") });
  assert.deepEqual(JSON.parse(readdir.result), ["sample.ts"]);

  const glob = await executor.request("glob", {
    path: path.join(cwd, "src"),
    pattern: "*.ts",
    ignore: ["**/.git/**", "**/node_modules/**"],
    limit: 10,
  });
  assert.deepEqual(JSON.parse(glob.result), [path.join(cwd, "src", "sample.ts")]);

  const grep = await executor.request("grep", {
    cwd,
    path: "src",
    pattern: "beta",
    literal: true,
  });
  assert.match(JSON.parse(grep.result).text, /sample\.ts:2:beta/);

  const missing = await executor.request("exists", { path: path.join(cwd, "missing") });
  assert.equal(missing.result, "false");
});

function fsMkdtemp() {
  const directory = path.join(os.tmpdir(), "pi-session-executor-" + randomUUID());
  mkdirSync(directory, { recursive: true });
  return directory;
}
