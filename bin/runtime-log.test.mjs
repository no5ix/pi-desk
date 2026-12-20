import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLogManager, formatLogLine, formatTimestamp, stripAnsi } from "./runtime-log.js";

test("timestamps are local ISO timestamps with milliseconds and timezone", () => {
  assert.match(formatTimestamp(new Date(2026, 11, 20, 19, 13, 2, 143)), /^2026-12-20T19:13:02\.143[+-]\d{2}:\d{2}$/);
});

test("severity classification is conservative and stderr is an error", () => {
  assert.match(formatLogLine({ source: "Runtime", stream: "stderr", message: "failed" }).plain, /\[ERROR\]/);
  assert.match(formatLogLine({ source: "Runtime", stream: "stdout", message: "[WARN] retrying" }).plain, /\[WARN\]/);
  assert.match(formatLogLine({ source: "Runtime", stream: "stdout", message: "mentions ERROR in prose" }).plain, /\[INFO\]/);
});

test("colors apply to the level label only and are absent from persisted text", () => {
  const record = formatLogLine({ source: "Runtime", stream: "stderr", message: "failure", env: { FORCE_COLOR: "1" }, terminalStream: { isTTY: false } });
  assert.match(record.terminal, /\u001b\[31m\[ERROR\]\u001b\[0m/);
  assert.equal(stripAnsi(record.terminal), record.plain);
});

test("NO_COLOR always disables ANSI output", () => {
  const record = formatLogLine({ source: "Runtime", stream: "stderr", message: "failure", env: { FORCE_COLOR: "1", NO_COLOR: "" }, terminalStream: { isTTY: true } });
  assert.doesNotMatch(record.terminal, /\u001b\[/);
});

test("manager timestamps partial lines and writes process and combined logs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-runtime-log-"));
  const combined = join(dir, "combined.log");
  const processLog = join(dir, "runtime.log");
  const terminal = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = function (chunk) { terminal.push(String(chunk)); return true; };
  try {
    const manager = createRuntimeLogManager({ combinedLogPath: combined, env: { NO_COLOR: "" } });
    const child = { stdout: new PassThrough(), stderr: new PassThrough(), once() { return this; } };
    manager.attach(child, { source: "Runtime", logPath: processLog });
    child.stdout.write("first ");
    child.stdout.write("line\nsecond line");
    child.stdout.end();
    child.stderr.end();
    await new Promise((resolve) => setImmediate(resolve));
    manager.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const own = readFileSync(processLog, "utf8");
    assert.match(own, /\[Runtime\].*first line/);
    assert.match(own, /\[Runtime\].*second line/);
    assert.equal(readFileSync(combined, "utf8"), own);
    assert.match(terminal.join(""), /first line/);
  } finally {
    process.stdout.write = originalWrite;
    rmSync(dir, { recursive: true, force: true });
  }
});
