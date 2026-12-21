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
  if (readLegacyJson(migrationMarker)?.legacyStoresImported === true) return;

  let changed = false;
  const web = readLegacyJson(join(agentDir, "pi-web", "settings.json"));
  const piSettings = readLegacyJson(join(agentDir, "settings.json"));
  const agents = readLegacyJson(join(agentDir, "agents", "settings.json"));
  const models = readLegacyJson(join(agentDir, "models.json"))
    ?? readLegacyJson(join(dirname(configPath), "pibak", "agent", "models.json"));
  const autoCompaction = readLegacyJson(join(dirname(configPath), "config", "auto-compaction.json"));

  if (web) {
    if (!config.artifacts && web.artifactsPrompt !== undefined) {
      config.artifacts = { promptEnabled: web.artifactsPrompt !== false };
      changed = true;
    }
    if (!config.chat && isRecord(web.chats)) {
      config.chat = { chats: web.chats };
      changed = true;
    }
    if (!config.appearance && isRecord(web.fonts)) {
      config.appearance = { fonts: web.fonts };
      changed = true;
    }
    if (!config.notifications && isRecord(web.ntfy)) {
      config.notifications = { ntfy: web.ntfy };
      changed = true;
    }
    if (!config.sessions && web.autoTitle !== undefined) {
      config.sessions = { autoTitle: web.autoTitle === true };
      changed = true;
    }
    if (!config.terminal && typeof web.terminalShell === "string") {
      config.terminal = { shell: web.terminalShell };
      changed = true;
    }
    if (!config.localNotification && isRecord(web.localNotification)) {
      config.localNotification = web.localNotification;
      changed = true;
    }
    if (!config.networkProxy && isRecord(web.networkProxy)) {
      config.networkProxy = web.networkProxy;
      changed = true;
    }
  }

  if (piSettings) {
    const piKeys = [
      "defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels",
      "codemode", "compaction", "packages", "subagents", "defaultTools",
      "followUpMode", "steeringMode", "notices",
    ] as const;
    const pi: Record<string, unknown> = {};
    for (const key of piKeys) {
      if (piSettings[key] !== undefined) pi[key] = piSettings[key];
    }
    if (Object.keys(pi).length > 0 && !config.pi) {
      config.pi = pi;
      changed = true;
    }
    const supervisor: Record<string, unknown> = {};
    if (isRecord(piSettings.supervisorTimeouts)) supervisor.timeouts = piSettings.supervisorTimeouts;
    if (isRecord(piSettings.supervisorTestMode)) supervisor.test = piSettings.supervisorTestMode;
    if (Object.keys(supervisor).length > 0 && !config.supervisor) {
      config.supervisor = supervisor;
      changed = true;
    }
  }

  if (agents && !config.subagents) {
    const subagents: Record<string, unknown> = {};
    for (const key of ["builtInEnabled", "disabledBuiltIns", "maxConcurrent"]) {
      if (agents[key] !== undefined) subagents[key] = agents[key];
    }
    if (Object.keys(subagents).length > 0) {
      config.subagents = subagents as PiDeskConfig["subagents"];
      changed = true;
    }
  }

  if (models && !config.models) {
    config.models = models;
    changed = true;
  }
  if (autoCompaction && !config.autoCompaction) {
    config.autoCompaction = autoCompaction;
    changed = true;
  }

  // Persist imported preferences before the marker. A crash must never mark a migration
  // complete while the canonical file still lacks the imported values.
  if (changed) {
    mkdirSync(dirname(configPath), { recursive: true });
    writePrivateFileAtomicSync(configPath, JSON.stringify(config, null, 2) + "\n");
  }
  mkdirSync(dirname(migrationMarker), { recursive: true });
  writePrivateFileAtomicSync(
    migrationMarker,
    JSON.stringify({ legacyStoresImported: true, completedAt: new Date().toISOString() }, null, 2) + "\n",
  );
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
    if (!Object.prototype.hasOwnProperty.call(config.pi, key)) continue;
    if (config.pi[key] === null) {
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
    syncPiSettingsProjectionSync(config);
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
