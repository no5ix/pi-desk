import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  getPiDeskConfigPath,
  importLegacyCwdConfigOnce,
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

function tempRoot(t) {
  return mkdtempSync(join(tmpdir(), "pi-desk-store-test-"));
}

test("the default config path is under the agentDir pi-web directory, not the process cwd", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  const path = getPiDeskConfigPath();
  assert.equal(path, join(agentDir, "pi-web", "pi-desk-conf.json"),
    "a strict-sandbox runtime worker's cwd is the project root, which its profile never lets it write; the shared agentDir pi-web directory is a named write allowance for both processes");
  updatePiDeskConfigSync((config) => { config.uiPreferences = { "pi-theme": "dark" }; });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).uiPreferences, { "pi-theme": "dark" },
    "the write lands at the default location and creates the pi-web directory");
});

test("importLegacyCwdConfigOnce imports the old cwd file once: merge, rename, marker", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  const legacyCwd = join(root, "checkout");
  mkdirSync(join(legacyCwd, "sub"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, legacyCwd);
  writeFileSync(join(legacyCwd, "pi-desk-conf.json"), JSON.stringify({
    version: 1,
    uiPreferences: { "pi-theme": "solarized", "pi-locale": "en" },
    supervisor: { timeouts: { modelNoProgressMs: 111111 } },
    models: { providers: {} },
    pi: { defaultModel: "stale" },
  }, null, 2));

  const first = importLegacyCwdConfigOnce();
  assert.equal(first.imported, true, "a legacy file at the process cwd is imported");

  const canonical = getPiDeskConfigPath();
  const config = JSON.parse(readFileSync(canonical, "utf8"));
  assert.deepEqual(config.uiPreferences, { "pi-theme": "solarized", "pi-locale": "en" },
    "missing values are copied in");
  assert.deepEqual(config.supervisor, { timeouts: { modelNoProgressMs: 111111 } });
  assert.equal(config.models, undefined, "the Pi-native models/pi stores are never imported");
  assert.equal(config.pi, undefined);
  assert.ok(!existsSync(join(legacyCwd, "pi-desk-conf.json")),
    "the old file is renamed: a live second copy invites edits the app never reads");
  assert.ok(existsSync(join(legacyCwd, "pi-desk-conf.json.migrated")));
  const marker = JSON.parse(readFileSync(join(agentDir, "pi-desk", "config-migrations.json"), "utf8"));
  assert.equal(marker.version, 4);
  assert.equal(marker.cwdConfigImported, true);

  const second = importLegacyCwdConfigOnce();
  assert.equal(second.imported, false);
  assert.equal(second.reason, "already imported", "the marker makes the import one-time");
});

test("importLegacyCwdConfigOnce lets the canonical config win every clash", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  const legacyCwd = join(root, "checkout");
  mkdirSync(legacyCwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, legacyCwd);
  const canonical = getPiDeskConfigPath();
  mkdirSync(dirname(canonical), { recursive: true });
  writeFileSync(canonical, JSON.stringify({
    version: 1,
    uiPreferences: { "pi-theme": "ayu" },
  }, null, 2));
  writeFileSync(join(legacyCwd, "pi-desk-conf.json"), JSON.stringify({
    version: 1,
    uiPreferences: { "pi-theme": "legacy-dark", "pi-locale": "de" },
    "brand-new-section": { kept: true },
  }, null, 2));

  assert.equal(importLegacyCwdConfigOnce().imported, true);
  const config = readPiDeskConfigSync();
  assert.equal(config.uiPreferences["pi-theme"], "ayu", "the canonical value wins the clash");
  assert.equal(config.uiPreferences["pi-locale"], "de", "a value the canonical file lacks is taken");
  assert.deepEqual(config["brand-new-section"], { kept: true }, "a whole section the canonical file lacks is taken");
});

test("importLegacyCwdConfigOnce with no legacy file marks the migration and imports nothing", (t) => {
  const root = tempRoot(t);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  withEnv(t, { agentDir });
  withCwd(t, root);
  const result = importLegacyCwdConfigOnce();
  assert.equal(result.imported, false);
  assert.equal(result.reason, "no readable file at the legacy cwd path");
  const marker = JSON.parse(readFileSync(join(agentDir, "pi-desk", "config-migrations.json"), "utf8"));
  assert.equal(marker.version, 4, "a machine with nothing at the old path is marked done: reads never chase it again");
});
