import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, existsSync, writeFileSync, openSync, closeSync, unlinkSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  getPiDeskConfigPath,
  importAgentDirConfigOnce,
  isPiDeskSentinelEnabledSync,
  readPiDeskConfigSync,
  updatePiDeskConfigSync,
} from "./store.ts";

function withEnv(t, { agentDir, configPath }) {
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const savedConfig = process.env.PI_DESK_CONFIG_PATH;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (configPath === undefined) delete process.env.PI_DESK_CONFIG_PATH;
  else process.env.PI_DESK_CONFIG_PATH = configPath;
  t.after(() => {
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    if (savedConfig === undefined) delete process.env.PI_DESK_CONFIG_PATH;
    else process.env.PI_DESK_CONFIG_PATH = savedConfig;
  });
}

function withCwd(t, cwd) {
  const previous = process.cwd();
  process.chdir(cwd);
  t.after(() => process.chdir(previous));
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "pi-desk-store-test-"));
}

test("the default config path is the repo-root pi-desk-conf.json, beside the code", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  const path = getPiDeskConfigPath();
  assert.equal(path, join(realpathSync(root), "pi-desk-conf.json"),
    "the file is tracked repo config (local-model preferences, no secrets) - the owner's rule; "
    + "sessions read and write it, and it never moves to a private location");
  updatePiDeskConfigSync((config) => { config.uiPreferences = { "pi-theme": "dark" }; });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).uiPreferences, { "pi-theme": "dark" },
    "the write lands at the repo-root path");
  assert.ok(!existsSync(join(agentDir, "pi-web", "pi-desk-conf.json")),
    "nothing is written under the agentDir as a side effect");
});

test("Sentinel and managed integrations share one opt-in config gate", (t) => {
  const root = tempRoot();
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  assert.equal(isPiDeskSentinelEnabledSync(), false, "missing configuration defaults to no-Sentinel mode");
  updatePiDeskConfigSync((config) => { config.security = { sentinelEnabled: true }; });
  assert.equal(isPiDeskSentinelEnabledSync(), true, "the single gate opts the retained Sentinel architecture in");
  updatePiDeskConfigSync((config) => { config.security = { sentinelEnabled: false }; });
  assert.equal(isPiDeskSentinelEnabledSync(), false, "the same gate disables it again");
});

test("importAgentDirConfigOnce imports the agentDir experiment back once: merge, rename, marker", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  const checkout = join(root, "checkout");
  mkdirSync(join(agentDir, "pi-web"), { recursive: true });
  mkdirSync(checkout, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, checkout);
  writeFileSync(join(agentDir, "pi-web", "pi-desk-conf.json"), JSON.stringify({
    version: 1,
    uiPreferences: { "pi-theme": "solarized", "pi-locale": "en" },
    supervisor: { timeouts: { modelNoProgressMs: 111111 } },
    models: { providers: {} },
    pi: { defaultModel: "stale" },
  }, null, 2));

  const first = importAgentDirConfigOnce();
  assert.equal(first.imported, true, "the agentDir copy is imported back into the repo file");

  const canonical = getPiDeskConfigPath();
  assert.equal(canonical, join(realpathSync(checkout), "pi-desk-conf.json"));
  const config = JSON.parse(readFileSync(canonical, "utf8"));
  assert.deepEqual(config.uiPreferences, { "pi-theme": "solarized", "pi-locale": "en" },
    "missing values are copied into the repo-root file");
  assert.deepEqual(config.supervisor, { timeouts: { modelNoProgressMs: 111111 } });
  assert.equal(config.models, undefined, "the Pi-native models/pi stores are never imported");
  assert.equal(config.pi, undefined);
  assert.ok(!existsSync(join(agentDir, "pi-web", "pi-desk-conf.json")),
    "the agentDir copy is renamed: a live second copy invites edits the app never reads");
  assert.ok(existsSync(join(agentDir, "pi-web", "pi-desk-conf.json.migrated")));
  const marker = JSON.parse(readFileSync(join(agentDir, "pi-desk", "config-migrations.json"), "utf8"));
  assert.equal(marker.version, 5);
  assert.equal(marker.agentDirConfigImported, true);

  const second = importAgentDirConfigOnce();
  assert.equal(second.imported, false);
  assert.equal(second.reason, "already imported", "the marker makes the import one-time");
});

test("importAgentDirConfigOnce lets the repo-root config win every clash", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  const checkout = join(root, "checkout");
  mkdirSync(join(agentDir, "pi-web"), { recursive: true });
  mkdirSync(checkout, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, checkout);
  writeFileSync(join(checkout, "pi-desk-conf.json"), JSON.stringify({
    version: 1,
    uiPreferences: { "pi-theme": "ayu" },
  }, null, 2));
  writeFileSync(join(agentDir, "pi-web", "pi-desk-conf.json"), JSON.stringify({
    version: 1,
    uiPreferences: { "pi-theme": "agent-dark", "pi-locale": "de" },
    "brand-new-section": { kept: true },
  }, null, 2));

  assert.equal(importAgentDirConfigOnce().imported, true);
  const config = readPiDeskConfigSync();
  assert.equal(config.uiPreferences["pi-theme"], "ayu", "the repo-root value wins the clash");
  assert.equal(config.uiPreferences["pi-locale"], "de", "a value the repo file lacks is taken");
  assert.deepEqual(config["brand-new-section"], { kept: true }, "a whole section the repo file lacks is taken");
});

test("legacy auto-compaction learning threshold migrates to the current property", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(join(root, "config", "auto-compaction.json"), JSON.stringify({
    enabled: true,
    contextThreshold: 72,
    learningDurationThresholdMs: 480_000,
    projects: {},
  }));
  const migrated = readPiDeskConfigSync().autoCompaction;
  assert.equal(migrated.longRunningCommandThresholdMs, 480_000);
  assert.equal(migrated.learningDurationThresholdMs, undefined);
});

test("canonical config legacy threshold migrates even after the store migration marker exists", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "pi-desk"), { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  writeFileSync(join(root, "pi-desk-conf.json"), JSON.stringify({
    version: 1,
    autoCompaction: { learningDurationThresholdMs: 540_000 },
  }));
  writeFileSync(join(agentDir, "pi-desk", "config-migrations.json"), JSON.stringify({
    version: 3,
    legacyStoresImported: true,
  }));
  const migrated = readPiDeskConfigSync().autoCompaction;
  assert.equal(migrated.longRunningCommandThresholdMs, 540_000);
  assert.equal(migrated.learningDurationThresholdMs, undefined);
});

test("current auto-compaction threshold wins over the legacy threshold during migration", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(join(root, "pi-desk-conf.json"), JSON.stringify({
    version: 1,
    autoCompaction: { longRunningCommandThresholdMs: 240_000 },
  }));
  writeFileSync(join(root, "config", "auto-compaction.json"), JSON.stringify({
    learningDurationThresholdMs: 480_000,
  }));
  const migrated = readPiDeskConfigSync().autoCompaction;
  assert.equal(migrated.longRunningCommandThresholdMs, 240_000);
});

test("importAgentDirConfigOnce with no agentDir file marks the migration and imports nothing", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  const result = importAgentDirConfigOnce();
  assert.equal(result.imported, false);
  assert.equal(result.reason, "no readable file at the agentDir path");
  const marker = JSON.parse(readFileSync(join(agentDir, "pi-desk", "config-migrations.json"), "utf8"));
  assert.equal(marker.version, 5, "a machine with nothing at the agentDir path is marked done: reads never chase it again");
});

test("canonical read migration waits for the shared lock and preserves a concurrent writer's update", async (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "pi-web"), { recursive: true });
  withEnv(t, { agentDir, configPath: join(root, "pi-desk-conf.json") });
  withCwd(t, root);
  const configPath = join(root, "pi-desk-conf.json");
  const lockPath = configPath + ".lock";
  writeFileSync(join(agentDir, "pi-web", "settings.json"), JSON.stringify({ artifactsPrompt: false }));
  const lockFd = openSync(lockPath, "wx", 0o600);
  writeFileSync(lockFd, String(process.pid));
  closeSync(lockFd);

  const storeUrl = new URL("./store.ts", import.meta.url).href;
  const childScript = `
    import { readPiDeskConfigSync } from ${JSON.stringify(storeUrl)};
    process.stdout.write("started\\n");
    readPiDeskConfigSync();
    process.stdout.write("finished\\n");
  `;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", childScript], {
    cwd: root,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_DESK_CONFIG_PATH: configPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("child did not start")), 5000);
      child.stdout.once("data", () => { clearTimeout(timeout); resolve(); });
      child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      autoCompaction: { projects: { "project-a": { label: "A", taskPatterns: [{ value: "build.sh" }] } } },
    }, null, 2) + "\n");
  } finally {
    unlinkSync(lockPath);
  }
  const exitCode = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("child timed out")); }, 8000);
    child.once("close", (code) => { clearTimeout(timeout); resolve(code); });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
  });
  assert.equal(exitCode, 0, stderr);
  assert.ok(stdout.includes("finished"), stdout);
  const latest = JSON.parse(readFileSync(configPath, "utf8"));
  assert.deepEqual(latest.autoCompaction.projects["project-a"].taskPatterns.map((p) => p.value), ["build.sh"],
    "migration must retain patterns committed by the writer that owned the lock");
  assert.equal(latest.artifacts.promptEnabled, false, "legacy settings are still imported after lock release");
});

test("canonical reads skip the lock after migrations are complete and no legacy fields remain", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "pi-desk"), { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  const configPath = join(root, "pi-desk-conf.json");
  writeFileSync(configPath, JSON.stringify({ version: 1, uiPreferences: { "pi-theme": "dark" } }));
  writeFileSync(join(agentDir, "pi-desk", "config-migrations.json"), JSON.stringify({ version: 3, legacyStoresImported: true }));
  const lockFd = openSync(configPath + ".lock", "wx", 0o600);
  writeFileSync(lockFd, String(process.pid));
  closeSync(lockFd);
  try {
    assert.deepEqual(readPiDeskConfigSync().uiPreferences, { "pi-theme": "dark" });
  } finally {
    unlinkSync(configPath + ".lock");
  }
});

test("canonical config reads strip a UTF-8 BOM before parsing", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "pi-desk"), { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  writeFileSync(join(agentDir, "pi-desk", "config-migrations.json"), JSON.stringify({ version: 3 }));
  writeFileSync(join(root, "pi-desk-conf.json"), "\uFEFF" + JSON.stringify({ version: 1, uiPreferences: { "pi-theme": "dark" } }));
  assert.deepEqual(readPiDeskConfigSync().uiPreferences, { "pi-theme": "dark" });
});
