import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compileSeatbeltPolicy } from "./seatbelt.ts";
import { sanitizeSandboxEnvironment } from "./launcher.ts";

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


test("Seatbelt policy denies both symlinked credential paths and their resolved targets", {
  skip: process.platform !== "darwin",
}, () => {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-seatbelt-symlink-"));
  const project = join(root, "project");
  const home = join(root, "home");
  const externalSecrets = join(root, "external-secrets");
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(project, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(externalSecrets, { recursive: true });
  symlinkSync(externalSecrets, join(home, ".ssh"));
  try {
    const policy = compileSeatbeltPolicy({
      projectRoot: project,
      agentHome: home,
      agentDir,
      tempRoot: join(root, "tmp", "pi"),
      env: {},
    });
    assert.ok(policy.profile.includes(join(home, ".ssh")));
    assert.ok(policy.profile.includes(externalSecrets));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("sandbox child environment drops credential material without matching unrelated variables", () => {
  const safe = sanitizeSandboxEnvironment({
    PATH: "/usr/bin",
    GITHUB_TOKEN: "secret",
    OPENAI_API_KEY: "secret",
    AWS_ACCESS_KEY_ID: "secret",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    TOKENIZERS_PARALLELISM: "false",
    NODE_ENV: "development",
  });
  assert.equal(safe.PATH, "/usr/bin");
  assert.equal(safe.NODE_ENV, "development");
  assert.equal(safe.TOKENIZERS_PARALLELISM, "false");
  assert.equal(safe.GITHUB_TOKEN, undefined);
  assert.equal(safe.OPENAI_API_KEY, undefined);
  assert.equal(safe.AWS_ACCESS_KEY_ID, undefined);
  assert.equal(safe.SSH_AUTH_SOCK, undefined);
});

test("Seatbelt policy rejects a redirected /tmp/pi root", {
  skip: process.platform !== "darwin",
}, () => {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-seatbelt-temp-link-"));
  const project = join(root, "project");
  const tempParent = join(root, "tmp");
  const redirected = join(root, "redirected");
  mkdirSync(project, { recursive: true });
  mkdirSync(tempParent, { recursive: true });
  mkdirSync(redirected, { recursive: true });
  symlinkSync(redirected, join(tempParent, "pi"));
  try {
    assert.throws(
      () => compileSeatbeltPolicy({ projectRoot: project, tempRoot: join(tempParent, "pi") }),
      /must not be a symlink/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
