import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "../atomic-file.ts";
import { isRecord } from "../is-record.ts";

/** Only user-adjustable Pi-desk preferences belong here. Implementation defaults stay in source. */
export interface PiDeskConfig {
  version: 1;
  /** Enables the retained Sentinel approval and Pi Desk-managed plugin integrations. Defaults off. */
  security?: { sentinelEnabled?: boolean };
  artifacts?: { promptEnabled?: boolean };
  chat?: { chats?: Record<string, unknown> };
  appearance?: { fonts?: Record<string, unknown> };
  notifications?: { ntfy?: Record<string, unknown> };
  sessions?: { autoTitle?: boolean };
  terminal?: { shell?: string };
  supervisor?: { timeouts?: Record<string, unknown>; limits?: Record<string, unknown>; test?: Record<string, unknown> };
  subagents?: { builtInEnabled?: boolean; disabledBuiltIns?: string[]; maxConcurrent?: number };
  autoCompaction?: Record<string, unknown>;
  mcp?: { global?: Record<string, unknown> };
  uiPreferences?: Record<string, unknown>;
  projects?: Record<string, unknown>;
  localNotification?: Record<string, unknown>;
  networkProxy?: Record<string, unknown>;
  plugins?: { sandboxed?: Record<string, boolean> };
  [key: string]: unknown;
}

/**
 * The canonical user-preference file is `pi-desk-conf.json` at the repository root - tracked in
 * git on purpose. This deployment runs local AI models only, so the file carries no secrets and
 * the owner wants it versioned beside the code, readable and writable by sessions (the per-session
 * executors and the web server can both write the checkout root; `git status` shows preference
 * edits as ordinary config diffs).
 *
 * The strict-sandbox runtime worker is the one process that must NOT write it: the shared runtime
 * profile carries NO project roots (lib/sandbox/launch.mjs "SECURITY BOUNDARY" - every project
 * write goes through a per-session executor), so a direct `fs` write from the runtime process
 * dies with `EPERM: ... open '<root>/pi-desk-conf.json.lock'`, and one such unguarded write in
 * the retired auto-compaction learning hook ended a live agent run. App-managed
 * `updatePiDeskConfigSync` writes remain in the web process (API routes). Supervised
 * session agents may also edit this canonical file to learn project task patterns;
 * each strict session receives an exact-file sandbox grant, never write access to
 * the config's parent directory. Session agents must coordinate with the sibling
 * `.lock` file and use same-directory temporary files plus atomic rename.
 * `PI_DESK_CONFIG_PATH` is the escape hatch for a packaged app whose cwd sits in its own bundle.
 */
export function getPiDeskConfigPath(): string {
  return resolve(process.env.PI_DESK_CONFIG_PATH || join(process.cwd(), "pi-desk-conf.json"));
}

function parseConfig(value: unknown, path: string): PiDeskConfig {
  if (!isRecord(value)) throw new Error(`Invalid Pi-desk configuration at ${path}: expected an object`);
  if (value.version !== undefined && value.version !== 1) {
    throw new Error(`Unsupported Pi-desk configuration version at ${path}: ${String(value.version)}`);
  }
  return { ...value, version: 1 } as PiDeskConfig;
}

function readLegacyJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** One-time import. The marker is runtime migration metadata, never user configuration. */
function importLegacyStores(config: PiDeskConfig, configPath: string): void {
  const agentDir = getAgentDir();
  const migrationMarker = join(agentDir, "pi-desk", "config-migrations.json");
  const marker = readLegacyJson(migrationMarker);
  let changed = false;
  // Pi-native settings belong to Pi's own settings.json and models.json. Remove
  // stale copies from the former central config without touching either native file.
  for (const key of ["models", "pi"] as const) {
    if (Object.prototype.hasOwnProperty.call(config, key)) {
      delete config[key];
      changed = true;
    }
  }
  // Earlier releases may already have copied the legacy property into the
  // canonical file and marked the store migration complete. Migrate that
  // in-place too, including installations that will take the early-return path.
  if (isRecord(config.autoCompaction)
    && config.autoCompaction.learningDurationThresholdMs !== undefined) {
    const autoCompaction = { ...config.autoCompaction };
    if (autoCompaction.longRunningCommandThresholdMs === undefined) {
      autoCompaction.longRunningCommandThresholdMs = autoCompaction.learningDurationThresholdMs;
    }
    delete autoCompaction.learningDurationThresholdMs;
    config.autoCompaction = autoCompaction;
    changed = true;
  }
  if ((marker?.version as number) >= 3) {
    if (changed) writePrivateFileAtomicSync(configPath, JSON.stringify(config, null, 2) + "\n");
    return;
  }
  const web = readLegacyJson(join(agentDir, "pi-web", "settings.json"));
  const agents = readLegacyJson(join(agentDir, "agents", "settings.json"));
  const autoCompaction = readLegacyJson(join(dirname(configPath), "config", "auto-compaction.json"));

  if (isRecord(config.uiPreferences) && typeof config.uiPreferences["pi-fonts"] === "string") {
    try {
      const legacyFonts: unknown = JSON.parse(config.uiPreferences["pi-fonts"] as string);
      if (isRecord(legacyFonts) && config.appearance?.fonts === undefined) {
        config.appearance = { ...config.appearance, fonts: legacyFonts };
        changed = true;
      }
    } catch {}
    const uiPreferences = { ...config.uiPreferences };
    delete uiPreferences["pi-fonts"];
    config.uiPreferences = uiPreferences;
    changed = true;
  }

  if (web) {
    if (web.artifactsPrompt !== undefined && config.artifacts?.promptEnabled === undefined) {
      config.artifacts = { ...config.artifacts, promptEnabled: web.artifactsPrompt !== false };
      changed = true;
    }
    if (isRecord(web.chats)) {
      const current = isRecord(config.chat?.chats) ? config.chat.chats : {};
      const merged = { ...web.chats, ...current };
      if (JSON.stringify(merged) !== JSON.stringify(current)) {
        config.chat = { ...config.chat, chats: merged };
        changed = true;
      }
    }
    if (isRecord(web.fonts)) {
      const current = isRecord(config.appearance?.fonts) ? config.appearance.fonts : {};
      const merged = { ...web.fonts, ...current };
      if (JSON.stringify(merged) !== JSON.stringify(current)) {
        config.appearance = { ...config.appearance, fonts: merged };
        changed = true;
      }
    }
    if (isRecord(web.ntfy)) {
      const current = isRecord(config.notifications?.ntfy) ? config.notifications.ntfy : {};
      const merged = { ...web.ntfy, ...current };
      if (JSON.stringify(merged) !== JSON.stringify(current)) {
        config.notifications = { ...config.notifications, ntfy: merged };
        changed = true;
      }
    }
    if (web.autoTitle !== undefined && config.sessions?.autoTitle === undefined) {
      config.sessions = { ...config.sessions, autoTitle: web.autoTitle === true };
      changed = true;
    }
    if (typeof web.terminalShell === "string" && config.terminal?.shell === undefined) {
      config.terminal = { ...config.terminal, shell: web.terminalShell };
      changed = true;
    }
    if (isRecord(web.localNotification)) {
      const current = isRecord(config.localNotification) ? config.localNotification : {};
      const merged = { ...web.localNotification, ...current };
      if (JSON.stringify(merged) !== JSON.stringify(current)) {
        config.localNotification = merged;
        changed = true;
      }
    }
    if (isRecord(web.networkProxy)) {
      const current = isRecord(config.networkProxy) ? config.networkProxy : {};
      const merged = { ...web.networkProxy, ...current };
      if (JSON.stringify(merged) !== JSON.stringify(current)) {
        config.networkProxy = merged;
        changed = true;
      }
    }
  }


  if (agents) {
    const subagents: Record<string, unknown> = isRecord(config.subagents) ? { ...config.subagents } : {};
    let subagentsChanged = false;
    for (const key of ["builtInEnabled", "disabledBuiltIns", "maxConcurrent"]) {
      if (subagents[key] === undefined && agents[key] !== undefined) {
        subagents[key] = agents[key];
        subagentsChanged = true;
      }
    }
    if (subagentsChanged) {
      config.subagents = subagents as PiDeskConfig["subagents"];
      changed = true;
    }
  }


  if (autoCompaction) {
    const current = isRecord(config.autoCompaction) ? { ...config.autoCompaction } : {};
    let compactionChanged = false;
    for (const key of ["enabled", "contextThreshold"] as const) {
      if (current[key] === undefined && autoCompaction[key] !== undefined) {
        current[key] = autoCompaction[key];
        compactionChanged = true;
      }
    }
    // The old UI stored this threshold under learningDurationThresholdMs. The
    // current collector reads longRunningCommandThresholdMs; migrate the value
    // without overwriting a value already saved under the current name.
    if (current.longRunningCommandThresholdMs === undefined
      && autoCompaction.learningDurationThresholdMs !== undefined) {
      current.longRunningCommandThresholdMs = autoCompaction.learningDurationThresholdMs;
      compactionChanged = true;
    }
    const legacyProjects = isRecord(autoCompaction.projects) ? autoCompaction.projects : {};
    const currentProjects = isRecord(current.projects) ? { ...current.projects } : {};
    for (const [id, rawProject] of Object.entries(legacyProjects)) {
      if (!isRecord(rawProject)) continue;
      const existing = isRecord(currentProjects[id]) ? currentProjects[id] as Record<string, unknown> : {};
      const legacyPatterns = Array.isArray(rawProject.taskPatterns) ? rawProject.taskPatterns : [];
      const existingPatterns = Array.isArray(existing.taskPatterns) ? existing.taskPatterns : [];
      const seen = new Set(existingPatterns.map((item) => isRecord(item) && typeof item.value === "string" ? item.value.toLocaleLowerCase() : ""));
      const missingPatterns = legacyPatterns.filter((item) => isRecord(item) && typeof item.value === "string" && !seen.has(item.value.toLocaleLowerCase()));
      const mergedProject = {
        ...rawProject,
        ...existing,
        ...(existing.label === undefined && rawProject.label !== undefined ? { label: rawProject.label } : {}),
        ...(missingPatterns.length > 0 || existing.taskPatterns === undefined
          ? { taskPatterns: [...existingPatterns, ...missingPatterns] }
          : {}),
      };
      if (JSON.stringify(mergedProject) !== JSON.stringify(existing)) {
        currentProjects[id] = mergedProject;
        compactionChanged = true;
      }
    }
    if (compactionChanged) {
      current.projects = currentProjects;
      config.autoCompaction = current;
      changed = true;
    } else if (!isRecord(config.autoCompaction)) {
      config.autoCompaction = current;
      changed = true;
    }
  }

  // Persist imported preferences before the marker. A crash must never mark a migration
  // complete while the canonical file still lacks the imported values.
  if (changed) {
    mkdirSync(dirname(configPath), { recursive: true });
    writePrivateFileAtomicSync(configPath, JSON.stringify(config, null, 2) + "\n");
  }
  if (marker?.version !== 3) {
    mkdirSync(dirname(migrationMarker), { recursive: true });
    writePrivateFileAtomicSync(
      migrationMarker,
      JSON.stringify({ version: 3, legacyStoresImported: true, completedAt: new Date().toISOString() }, null, 2) + "\n",
    );
  }
}


/** Read and migrate the repository-owned config. Caller must hold the canonical config lock when migration is enabled. */
function readPiDeskConfigUnlocked(path: string, migrateCanonical: boolean): PiDeskConfig {
  let config: PiDeskConfig;
  if (!existsSync(path)) {
    config = { version: 1 };
  } else {
    const content = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    if (!content.trim()) {
      config = { version: 1 };
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch (error) {
        throw new SyntaxError(`Invalid Pi-desk configuration at ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      config = parseConfig(parsed, path);
    }
  }
  if (migrateCanonical) importLegacyStores(config, path);
  return config;
}

function needsCanonicalConfigMigration(config: PiDeskConfig): boolean {
  return Object.prototype.hasOwnProperty.call(config, "models")
    || Object.prototype.hasOwnProperty.call(config, "pi")
    || (isRecord(config.autoCompaction) && config.autoCompaction.learningDurationThresholdMs !== undefined)
    || (isRecord(config.uiPreferences) && typeof config.uiPreferences["pi-fonts"] === "string");
}

/**
 * The v3 marker is written only after legacy stores have been merged into the
 * canonical file. Read it before the config: observing v3 therefore guarantees
 * the subsequent atomic config read cannot see the pre-migration file.
 */
function legacyStoreMigrationComplete(): boolean {
  const marker = readLegacyJson(join(getAgentDir(), "pi-desk", "config-migrations.json"));
  return typeof marker?.version === "number" && marker.version >= 3;
}

/** Read the repository-owned config. Lock only while a canonical migration may still write. */
export function readPiDeskConfigSync(path = getPiDeskConfigPath()): PiDeskConfig {
  if (path !== getPiDeskConfigPath()) return readPiDeskConfigUnlocked(path, false);

  // Ordinary reads are lock-free after migration. Atomic rename keeps each
  // read internally consistent; writers still serialize all read-modify-writes.
  if (legacyStoreMigrationComplete()) {
    const config = readPiDeskConfigUnlocked(path, false);
    if (!needsCanonicalConfigMigration(config)) return config;
  }

  mkdirSync(dirname(path), { recursive: true });
  const release = acquireConfigLock(path);
  try {
    return readPiDeskConfigUnlocked(path, true);
  } finally {
    release();
  }
}

/** One authoritative feature gate for Sentinel and its managed integrations. Missing/invalid config is off. */
export function isPiDeskSentinelEnabledSync(): boolean {
  try {
    return readPiDeskConfigSync().security?.sentinelEnabled === true;
  } catch {
    return false;
  }
}

function acquireConfigLock(path: string): () => void {
  const lockPath = `${path}.lock`;
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5_000;

  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return () => {
        try { unlinkSync(lockPath); } catch {}
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let owner: number | undefined;
      try { owner = Number(readFileSync(lockPath, "utf8")); } catch {}
      if (owner && Number.isInteger(owner)) {
        try {
          process.kill(owner, 0);
        } catch (probeError) {
          if ((probeError as NodeJS.ErrnoException).code === "ESRCH") {
            try { unlinkSync(lockPath); } catch {}
            continue;
          }
        }
      } else {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 30_000) unlinkSync(lockPath);
        } catch {}
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Pi-desk configuration lock: ${lockPath}`);
      }
      Atomics.wait(waitCell, 0, 0, 10);
    }
  }
}

/** Serialize read-modify-write operations across the web server and runtime processes. */
export function updatePiDeskConfigSync<T>(
  update: (config: PiDeskConfig) => T,
  path = getPiDeskConfigPath(),
): T {
  mkdirSync(dirname(path), { recursive: true });
  const release = acquireConfigLock(path);
  try {
    const config = readPiDeskConfigUnlocked(path, path === getPiDeskConfigPath());
    const result = update(config);
    config.version = 1;
    writePrivateFileAtomicSync(path, JSON.stringify(config, null, 2) + "\n");
    return result;
  } finally {
    release();
  }
}

export function readPiDeskConfigSectionSync<T>(
  section: string,
  path = getPiDeskConfigPath(),
): T | undefined {
  return readPiDeskConfigSync(path)[section] as T | undefined;
}

function markCwdConfigImported(markerPath: string, previous: Record<string, unknown> | undefined): void {
  mkdirSync(dirname(markerPath), { recursive: true });
  writePrivateFileAtomicSync(markerPath, JSON.stringify({
    ...previous,
    version: 5,
    legacyStoresImported: true,
    agentDirConfigImported: true,
    completedAt: new Date().toISOString(),
  }, null, 2) + "\n");
}

/** Copy values the canonical config is missing; the canonical config wins every clash. */
function mergeMissingConfigSections(config: PiDeskConfig, legacy: Record<string, unknown>): boolean {
  let changed = false;
  for (const [key, value] of Object.entries(legacy)) {
    // `models`/`pi` are Pi-native stores importLegacyStores strips; `version` is ours.
    if (key === "version" || key === "models" || key === "pi") continue;
    const current = config[key];
    if (current === undefined) {
      config[key] = value;
      changed = true;
      continue;
    }
    if (isRecord(current) && isRecord(value)) {
      for (const [subKey, subValue] of Object.entries(value)) {
        if (current[subKey] === undefined) {
          current[subKey] = subValue;
          changed = true;
        }
      }
    }
  }
  return changed;
}

/**
 * One-time startup import of the brief `<agentDir>/pi-web/pi-desk-conf.json` experiment.
 *
 * One build moved the config under the agent directory; the owner rejected that shape (the file
 * is repo-tracked config, no secrets - this deployment runs local models only). On startup the
 * web server merges any values the repo-root file is missing from the agentDir copy (the repo
 * file wins every clash), renames the agentDir copy to `pi-desk-conf.json.migrated` so no second
 * canonical copy survives to confuse an edit, and records migration `version: 5` beside the v3
 * store-merge marker. Called from web startup (`instrumentation-node.ts`), never from a plain
 * config read. It never throws - a failed import must not take startup down, and every consumer
 * falls back to source defaults.
 */
export function importAgentDirConfigOnce(): { imported: boolean; reason?: string } {
  const configPath = getPiDeskConfigPath();
  try {
    // Guarantee the v3 store merge (pi-web/settings.json, agents/settings.json,
    // auto-compaction) runs before this one-way import marks migration complete.
    readPiDeskConfigSync(configPath);
    const markerPath = join(getAgentDir(), "pi-desk", "config-migrations.json");
    const marker = readLegacyJson(markerPath);
    if ((marker?.version as number) >= 5) return { imported: false, reason: "already imported" };
    const agentDirPath = join(getAgentDir(), "pi-web", "pi-desk-conf.json");
    if (agentDirPath === configPath) {
      markCwdConfigImported(markerPath, marker);
      return { imported: false, reason: "the canonical file is the agentDir file" };
    }
    const legacy = readLegacyJson(agentDirPath);
    if (!legacy) {
      markCwdConfigImported(markerPath, marker);
      return { imported: false, reason: "no readable file at the agentDir path" };
    }
    updatePiDeskConfigSync((config) => {
      mergeMissingConfigSections(config, legacy);
    });
    try {
      renameSync(agentDirPath, `${agentDirPath}.migrated`);
    } catch {
      // The other startup process won the rename; the import is idempotent.
    }
    markCwdConfigImported(markerPath, marker);
    return { imported: true };
  } catch (error) {
    return { imported: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
