import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { isRecord } from "./is-record.ts";
import { getPiDeskConfigPath, readPiDeskConfigSync, updatePiDeskConfigSync } from "./pi-desk-config/store.ts";
import { DEFAULT_LONG_RUNNING_COMMAND_THRESHOLD_MS, isValidLongRunningCommandThresholdMs, normalizeLongRunningCommandThresholdMs } from "./long-running-command-collector.ts";

export type AutoCompactionPattern = { value: string; [key: string]: unknown };
export type AutoCompactionProject = { label: string; taskPatterns: AutoCompactionPattern[]; [key: string]: unknown };
export type AutoCompactionConfig = {
  [key: string]: unknown;
  enabled: boolean;
  contextThreshold: number;
  /** Minimum duration (ms) for a shell execution to be collected for pattern learning. Collection only — never a compaction trigger. */
  longRunningCommandThresholdMs: number;
  projects: Record<string, AutoCompactionProject>;
};

export const DEFAULT_AUTO_COMPACTION_CONFIG: AutoCompactionConfig = {
  enabled: true,
  contextThreshold: 80,
  longRunningCommandThresholdMs: DEFAULT_LONG_RUNNING_COMMAND_THRESHOLD_MS,
  projects: {},
};

export function autoCompactionConfigPath(): string {
  return getPiDeskConfigPath();
}

export function normalizeTaskPattern(value: string): string {
  return value
    .replace(/\r/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^\s*(?:cd\s+[^;&|]+\s*(?:&&|;|\|\|)\s*)+/, "")
    .replace(/\s*\|\s*tee\s+[^;&|]+/g, "")
    .replace(/\s*;\s*echo\s+\$\?\s*$/i, "")
    .trim()
    .toLocaleLowerCase();
}

export function matchesTaskPattern(pattern: string, command: string, name = ""): boolean {
  const needle = normalizeTaskPattern(pattern);
  return Boolean(needle) && (
    normalizeTaskPattern(command).includes(needle)
    || normalizeTaskPattern(name).includes(needle)
  );
}

function parsePattern(raw: unknown): AutoCompactionPattern | null {
  if (typeof raw === "string") return raw.trim() ? { value: raw.trim() } : null;
  if (!isRecord(raw) || typeof raw.value !== "string" || !raw.value.trim()) return null;
  // Older config files may contain source: "learned". Preserve existing pattern values,
  // but treat every pattern as user-managed from this version onward.
  return { ...raw, value: raw.value.trim() };
}

export function parseAutoCompactionConfig(raw: unknown): AutoCompactionConfig {
  if (!isRecord(raw)) return structuredClone(DEFAULT_AUTO_COMPACTION_CONFIG);
  const projects: Record<string, AutoCompactionProject> = {};
  if (isRecord(raw.projects)) {
    for (const [id, item] of Object.entries(raw.projects)) {
      if (!isRecord(item)) continue;
      projects[id] = {
        ...item,
        label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : id,
        taskPatterns: Array.isArray(item.taskPatterns)
          ? item.taskPatterns.map(parsePattern).filter((pattern): pattern is AutoCompactionPattern => pattern !== null)
          : [],
      };
    }
  }
  return {
    ...raw,
    enabled: raw.enabled !== false,
    contextThreshold: typeof raw.contextThreshold === "number" && Number.isFinite(raw.contextThreshold)
      ? Math.min(100, Math.max(1, raw.contextThreshold))
      : DEFAULT_AUTO_COMPACTION_CONFIG.contextThreshold,
    longRunningCommandThresholdMs: isValidLongRunningCommandThresholdMs(raw.longRunningCommandThresholdMs)
      ? normalizeLongRunningCommandThresholdMs(raw.longRunningCommandThresholdMs)
      : DEFAULT_LONG_RUNNING_COMMAND_THRESHOLD_MS,
    projects,
  };
}

export function readAutoCompactionConfig(path = autoCompactionConfigPath()): AutoCompactionConfig {
  try {
    return parseAutoCompactionConfig(readPiDeskConfigSync(path).autoCompaction);
  } catch {
    return structuredClone(DEFAULT_AUTO_COMPACTION_CONFIG);
  }
}

export function writeAutoCompactionConfig(
  config: AutoCompactionConfig,
  path = autoCompactionConfigPath(),
): AutoCompactionConfig {
  const normalized = parseAutoCompactionConfig(config);
  updatePiDeskConfigSync((root) => {
    root.autoCompaction = normalized as unknown as Record<string, unknown>;
  }, path);
  return normalized;
}

const projectIdentityCache = new Map<string, { id: string; label: string }>();

export function resolveAutoCompactionProjectId(cwd: string): { id: string; label: string } {
  const root = resolve(cwd || process.cwd());
  const cached = projectIdentityCache.get(root);
  if (cached) return cached;
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    }).trim();
    if (remote) {
      const normalized = remote
        .replace(/^git@github\.com:/i, "https://github.com/")
        .replace(/^ssh:\/\/git@github\.com\//i, "https://github.com/")
        .replace(/\.git$/i, "")
        .replace(/\/$/, "")
        .toLocaleLowerCase();
      const result = { id: `remote:${normalized}`, label: normalized.split("/").slice(-2).join("/") };
      projectIdentityCache.set(root, result);
      return result;
    }
  } catch {}
  const result = {
    id: `path:${root.replace(/\\/g, "/").toLocaleLowerCase()}`,
    label: root.split(/[\\/]/).filter(Boolean).at(-1) ?? root,
  };
  projectIdentityCache.set(root, result);
  return result;
}

/** Add only genuinely new patterns to one project, preserving everything else. Returns whether anything changed. */
export function addTaskPatternsToProject(
  config: AutoCompactionConfig,
  projectId: string,
  label: string,
  values: string[],
): { config: AutoCompactionConfig; added: string[]; changed: boolean } {
  const normalized = parseAutoCompactionConfig(config);
  const existing = normalized.projects[projectId] ?? { label, taskPatterns: [] };
  const seen = new Set(existing.taskPatterns.map((p) => normalizeTaskPattern(p.value)));
  const added: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = normalizeTaskPattern(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    added.push(trimmed);
  }
  if (added.length === 0) return { config: normalized, added, changed: false };
  normalized.projects[projectId] = { ...existing, label: existing.label, taskPatterns: [...existing.taskPatterns, ...added.map((value) => ({ value }))] };
  return { config: normalized, added, changed: true };
}

export function writeTaskPatternsForProject(projectId: string, label: string, values: string[], path = autoCompactionConfigPath()): { config: AutoCompactionConfig; added: string[]; changed: boolean } {
  const current = readAutoCompactionConfig(path);
  const result = addTaskPatternsToProject(current, projectId, label, values);
  if (result.changed) writeAutoCompactionConfig(result.config, path);
  return result;
}
