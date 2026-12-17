import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compileSeatbeltPolicy } from "./seatbelt.ts";

test("Seatbelt policy is fail-closed and scopes writes to the project and /tmp/pi", {
  skip: process.platform !== "darwin",
}, () => {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-seatbelt-"));
  const project = join(root, "project");
  const temp = join(root, "tmp", "pi");
  mkdirSync(project, { recursive: true });
  try {
    const policy = compileSeatbeltPolicy({ projectRoot: project, tempRoot: temp });
    assert.match(policy.profile, /\(deny default\)/);
    assert.match(policy.profile, /\(allow file-read\*\)/);
    assert.match(policy.profile, /\.ssh/);
    assert.match(policy.profile, /auth\.json/);
    assert.match(policy.profile, /\.env/);
    assert.match(policy.profile, /\.git\/hooks/);
    assert.match(policy.profile, /\(allow network\*\)/);
    assert.ok(policy.profile.includes(policy.projectRoot));
    assert.ok(policy.profile.includes(policy.tempRoot));
    assert.ok(!policy.profile.includes('(subpath "' + root + '")'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt policy rejects overlapping project and temp roots", {
  skip: process.platform !== "darwin",
}, () => {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-seatbelt-overlap-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  try {
    assert.throws(
      () => compileSeatbeltPolicy({ projectRoot: project, tempRoot: join(project, "tmp") }),
      /must be disjoint/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
