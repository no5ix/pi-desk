import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "../atomic-file.ts";
import { isRecord } from "../is-record.ts";
import { mergeStoredLiteralApiKeys } from "../models-config-redaction.ts";

/** Only user-adjustable Pi-desk preferences belong here. Implementation defaults stay in source. */
export interface PiDeskConfig {
  version: 1;
  artifacts?: { promptEnabled?: boolean };
  chat?: { chats?: Record<string, unknown> };
  appearance?: { fonts?: Record<string, unknown> };
  notifications?: { ntfy?: Record<string, unknown> };
  sessions?: { autoTitle?: boolean };
  terminal?: { shell?: string };
  supervisor?: { timeouts?: Record<string, unknown>; test?: Record<string, unknown> };
  subagents?: { builtInEnabled?: boolean; disabledBuiltIns?: string[]; maxConcurrent?: number };
  autoCompaction?: Record<string, unknown>;
  models?: Record<string, unknown>;
  mcp?: { global?: Record<string, unknown> };
  pi?: Record<string, unknown>;
  uiPreferences?: Record<string, unknown>;
  projects?: Record<string, unknown>;
  localNotification?: Record<string, unknown>;
  networkProxy?: Record<string, unknown>;
  [key: string]: unknown;
}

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
  if (marker?.version === 3) return;

  let changed = false;
  const web = readLegacyJson(join(agentDir, "pi-web", "settings.json"));
  const piSettings = readLegacyJson(join(agentDir, "settings.json"));
  const agents = readLegacyJson(join(agentDir, "agents", "settings.json"));
  const models = readLegacyJson(join(agentDir, "models.json"))
    ?? readLegacyJson(join(dirname(configPath), "pibak", "agent", "models.json"));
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

  if (piSettings) {
    const piKeys = [
      "defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels",
      "codemode", "compaction", "packages", "subagents", "defaultTools",
      "followUpMode", "steeringMode", "notices",
    ] as const;
    const pi: Record<string, unknown> = isRecord(config.pi) ? { ...config.pi } : {};
    let piChanged = false;
    for (const key of piKeys) {
      if (pi[key] === undefined && piSettings[key] !== undefined) {
        pi[key] = piSettings[key];
        piChanged = true;
      }
    }
    if (piChanged) {
      config.pi = pi;
      changed = true;
    }
    const supervisor: NonNullable<PiDeskConfig["supervisor"]> = {};
    if (isRecord(piSettings.supervisorTimeouts)) supervisor.timeouts = piSettings.supervisorTimeouts;
    if (isRecord(piSettings.supervisorTestMode)) supervisor.test = piSettings.supervisorTestMode;
    if (Object.keys(supervisor).length > 0) {
      const current: NonNullable<PiDeskConfig["supervisor"]> = isRecord(config.supervisor) ? { ...config.supervisor } : {};
      let supervisorChanged = false;
      for (const key of ["timeouts", "test"] as const) {
        if (current[key] === undefined && supervisor[key] !== undefined) {
          current[key] = supervisor[key];
          supervisorChanged = true;
        }
      }
      if (supervisorChanged) {
        config.supervisor = current;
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

  if (models) {
    if (!isRecord(config.models)) {
      config.models = models;
      changed = true;
    } else if (isRecord(config.models.providers) && isRecord(models.providers)) {
      const providers = mergeStoredLiteralApiKeys(
        config.models.providers as Record<string, Record<string, unknown>>,
        models.providers as Record<string, Record<string, unknown>>,
      );
      if (JSON.stringify(providers) !== JSON.stringify(config.models.providers)) {
        config.models = { ...config.models, providers };
        changed = true;
      }
    }
  }
  if (autoCompaction) {
    const current = isRecord(config.autoCompaction) ? { ...config.autoCompaction } : {};
    let compactionChanged = false;
    for (const key of ["enabled", "contextThreshold", "learningDurationThresholdMs"] as const) {
      if (current[key] === undefined && autoCompaction[key] !== undefined) {
        current[key] = autoCompaction[key];
        compactionChanged = true;
      }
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


const PI_SETTINGS_PROJECTION_KEYS = [
  "defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels",
  "codemode", "compaction", "packages", "subagents", "defaultTools",
  "followUpMode", "steeringMode", "notices",
] as const;

/** Pi requires its native settings.json; it is a projection of Pi-desk's canonical Pi settings. */
export function syncPiSettingsProjectionSync(config: PiDeskConfig): void {
  if (!isRecord(config.pi)) return;
  const path = join(getAgentDir(), "settings.json");
  let current: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      const content = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
      if (content.trim()) {
        const parsed: unknown = JSON.parse(content);
        if (!isRecord(parsed)) return;
        current = parsed;
      }
    } catch {
      // Do not overwrite a malformed Pi-native file; Pi must be allowed to report it.
      return;
    }
  }
  let changed = false;
  const next: Record<string, unknown> = { ...current };
  for (const key of PI_SETTINGS_PROJECTION_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(config.pi, key) || config.pi[key] === null) {
      if (Object.prototype.hasOwnProperty.call(next, key)) { delete next[key]; changed = true; }
      continue;
    }
    if (JSON.stringify(current[key]) !== JSON.stringify(config.pi[key])) {
      next[key] = config.pi[key];
      changed = true;
    }
  }
  if (!changed) return;
  mkdirSync(dirname(path), { recursive: true });
  writePrivateFileAtomicSync(path, JSON.stringify(next, null, 2) + "\n");
}

/** Read the repository-owned config. Missing user values are resolved by source-code defaults. */
export function readPiDeskConfigSync(path = getPiDeskConfigPath()): PiDeskConfig {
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
  if (path === getPiDeskConfigPath()) {
    importLegacyStores(config, path);
    if (!process.env.NODE_TEST_CONTEXT) syncPiSettingsProjectionSync(config);
  }
  return config;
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
    const config = readPiDeskConfigSync(path);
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
