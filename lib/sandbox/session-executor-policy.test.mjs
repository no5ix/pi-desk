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
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-policy-home-"));

function setup() {
  for (const directory of [PROJECT, EXTRA, OUTSIDE, path.join(FIX, "tmp")]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
}
function cleanup() {
  try { fs.rmSync(FIX, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}

describe("per-session Seatbelt write roots", { skip: darwin ? false : "macOS-only Seatbelt backend" }, () => {
  after(cleanup);

  test("session profile grants its project and configured writable roots, but not sibling paths", () => {
    setup();
    const normalized = normalizePolicy({
      mode: "strict",
      home: HOME,
      workspace: PROJECT,
      writableRoots: [PROJECT, EXTRA],
    });
    assert.equal(normalized.ok, true, normalized.ok ? "" : normalized.errors.join("; "));
    normalized.policy.tmpRoot = path.join(FIX, "tmp");
    const profilePath = path.join(FIX, "session.sb");
    fs.writeFileSync(profilePath, buildSeatbeltProfile(normalized.policy), { mode: 0o600 });
    const probePath = path.join(FIX, "probe.cjs");
    fs.writeFileSync(probePath, [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const result = {};',
      'for (const [name, file] of Object.entries({ project: process.env.PROJECT_WRITE, extra: process.env.EXTRA_WRITE, outside: process.env.OUTSIDE_WRITE })) {',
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
        OUTSIDE_WRITE: path.join(OUTSIDE, "denied.txt"),
      },
    });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result[path.join(PROJECT, "allowed.txt")], undefined);
    assert.equal(result.project, "OK");
    assert.equal(result.extra, "OK");
    assert.ok(["EPERM", "EACCES"].includes(result.outside));
    assert.equal(fs.readFileSync(path.join(PROJECT, "allowed.txt"), "utf8"), "project");
    assert.equal(fs.readFileSync(path.join(EXTRA, "allowed.txt"), "utf8"), "extra");
    assert.equal(fs.existsSync(path.join(OUTSIDE, "denied.txt")), false);
  });
});
