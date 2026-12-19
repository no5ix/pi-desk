import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import { normalizePolicy } from "./core.mjs";
import { buildSeatbeltProfile } from "./seatbelt.mjs";

const darwin = process.platform === "darwin";
const FIX = path.join("/tmp/pi", "session-policy-proof-" + process.pid + "-" + Date.now().toString(36));
const PROJECT = path.join(FIX, "project");
const EXTRA = path.join(FIX, "configured-extra");
const OUTSIDE = path.join(FIX, "outside");
const SCRATCH = path.join(FIX, "session-scratch");
let HOME;
let AGENT;

function setup() {
  HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-policy-home-"));
  AGENT = path.join(HOME, ".pi", "agent");
  for (const directory of [PROJECT, EXTRA, OUTSIDE, SCRATCH, path.join(SCRATCH, "tmp"), path.join(AGENT, "chats")]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
}
function cleanup() {
  try { fs.rmSync(FIX, { recursive: true, force: true }); } catch {}
  if (HOME) {
    try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
    HOME = undefined;
  }
}

after(cleanup);

describe("per-session Seatbelt write roots", { skip: darwin ? false : "macOS-only Seatbelt backend" }, () => {
  test("session profile grants its project, configured roots, and private scratch, but not sibling paths", () => {
    setup();
    const normalized = normalizePolicy({
      mode: "strict",
      home: HOME,
      agentDir: AGENT,
      workspace: PROJECT,
      writableRoots: [PROJECT, EXTRA, SCRATCH],
    });
    assert.equal(normalized.ok, true, normalized.ok ? "" : normalized.errors.join("; "));
    normalized.policy.tmpRoot = path.join(SCRATCH, "tmp");
    const sessionPolicy = {
      ...normalized.policy,
      agentWritePaths: [],
      extraWritablePaths: [],
      extraWritableRegexes: [],
    };
    const profilePath = path.join(FIX, "session.sb");
    fs.writeFileSync(profilePath, buildSeatbeltProfile(sessionPolicy), { mode: 0o600 });
    const probePath = path.join(FIX, "probe.cjs");
    fs.writeFileSync(probePath, [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const result = {};',
      'for (const [name, file] of Object.entries({ project: process.env.PROJECT_WRITE, extra: process.env.EXTRA_WRITE, scratch: process.env.SCRATCH_WRITE, tmp: process.env.TMP_WRITE, outside: process.env.OUTSIDE_WRITE, agent: process.env.AGENT_WRITE })) {',
      '  try { fs.writeFileSync(file, name); result[name] = "OK"; } catch (error) { result[name] = error.code || "ERROR"; }',
      '}',
      'process.stdout.write(JSON.stringify(result));',
    ].join("\n"));
    const run = spawnSync("/usr/bin/sandbox-exec", ["-f", profilePath, process.execPath, probePath], {
      encoding: "utf8",
      timeout: 10000,
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME,
        PROJECT_WRITE: path.join(PROJECT, "allowed.txt"),
        EXTRA_WRITE: path.join(EXTRA, "allowed.txt"),
        SCRATCH_WRITE: path.join(SCRATCH, "scratch.txt"),
        TMP_WRITE: path.join(SCRATCH, "tmp", "tmp.txt"),
        OUTSIDE_WRITE: path.join(OUTSIDE, "denied.txt"),
        AGENT_WRITE: path.join(AGENT, "chats", "denied.txt"),
      },
    });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.project, "OK");
    assert.equal(result.extra, "OK");
    assert.equal(result.scratch, "OK");
    assert.equal(result.tmp, "OK");
    assert.ok(["EPERM", "EACCES"].includes(result.outside));
    assert.ok(["EPERM", "EACCES"].includes(result.agent));
    assert.equal(fs.readFileSync(path.join(PROJECT, "allowed.txt"), "utf8"), "project");
    assert.equal(fs.readFileSync(path.join(EXTRA, "allowed.txt"), "utf8"), "extra");
    assert.equal(fs.readFileSync(path.join(SCRATCH, "scratch.txt"), "utf8"), "scratch");
    assert.equal(fs.readFileSync(path.join(SCRATCH, "tmp", "tmp.txt"), "utf8"), "tmp");
    assert.equal(fs.existsSync(path.join(OUTSIDE, "denied.txt")), false);
    assert.equal(fs.existsSync(path.join(AGENT, "chats", "denied.txt")), false);
  });
});
