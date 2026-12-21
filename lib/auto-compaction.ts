import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve, join } from "node:path";
import { isRecord } from "./is-record.ts";
export type AutoCompactionPattern = { value: string; source: "learned" | "manual" };
export type AutoCompactionProject = { label: string; taskPatterns: AutoCompactionPattern[] };
export type AutoCompactionConfig = { enabled: boolean; contextThreshold: number; learningDurationThresholdMs: number; projects: Record<string, AutoCompactionProject> };
export const DEFAULT_AUTO_COMPACTION_CONFIG: AutoCompactionConfig = { enabled: true, contextThreshold: 80, learningDurationThresholdMs: 300000, projects: {} };
export function autoCompactionConfigPath(): string { return join(process.cwd(), "config", "auto-compaction.json"); }
export function normalizeTaskText(value: string): string {
  return value.replace(/\r/g, " ").replace(/\s+/g, " ").replace(/^\s*(?:cd\s+[^;&|]+\s*(?:&&|;|\|\|)\s*)+/, "").replace(/\s*\|\s*tee\s+[^;&|]+/g, "").replace(/\s*;\s*echo\s+\$\?\s*$/i, "").trim();
}
export function normalizeTaskPattern(value: string): string { return normalizeTaskText(value).toLocaleLowerCase(); }
export function matchesTaskPattern(pattern: string, command: string, name = ""): boolean {
  const needle = normalizeTaskPattern(pattern);
  return Boolean(needle) && (normalizeTaskPattern(command).includes(needle) || normalizeTaskPattern(name).includes(needle));
}
function parsePattern(raw: unknown): AutoCompactionPattern | null {
  if (typeof raw === "string") return raw.trim() ? { value: raw.trim(), source: "manual" } : null;
  if (!isRecord(raw) || typeof raw.value !== "string" || !raw.value.trim()) return null;
  return { value: raw.value.trim(), source: raw.source === "learned" ? "learned" : "manual" };
}
export function parseAutoCompactionConfig(raw: unknown): AutoCompactionConfig {
  if (!isRecord(raw)) return structuredClone(DEFAULT_AUTO_COMPACTION_CONFIG);
  const projects: Record<string, AutoCompactionProject> = {};
  if (isRecord(raw.projects)) for (const [id, item] of Object.entries(raw.projects)) {
    if (!isRecord(item)) continue;
    projects[id] = { label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : id,
      taskPatterns: Array.isArray(item.taskPatterns) ? item.taskPatterns.map(parsePattern).filter((p): p is AutoCompactionPattern => p !== null) : [] };
  }
  return { enabled: raw.enabled !== false,
    contextThreshold: typeof raw.contextThreshold === "number" && Number.isFinite(raw.contextThreshold) ? Math.min(100, Math.max(1, raw.contextThreshold)) : 80,
    learningDurationThresholdMs: typeof raw.learningDurationThresholdMs === "number" && Number.isFinite(raw.learningDurationThresholdMs) ? Math.max(1000, Math.round(raw.learningDurationThresholdMs)) : 300000,
    projects };
}
export function readAutoCompactionConfig(path = autoCompactionConfigPath()): AutoCompactionConfig {
  try { return existsSync(path) ? parseAutoCompactionConfig(JSON.parse(readFileSync(path, "utf8"))) : structuredClone(DEFAULT_AUTO_COMPACTION_CONFIG); }
  catch { return structuredClone(DEFAULT_AUTO_COMPACTION_CONFIG); }
}
export function writeAutoCompactionConfig(config: AutoCompactionConfig, path = autoCompactionConfigPath()): AutoCompactionConfig {
  const normalized = parseAutoCompactionConfig(config); mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`; writeFileSync(temporary, JSON.stringify(normalized, null, 2) + "\n", "utf8"); renameSync(temporary, path); return normalized;
}
const projectIdentityCache = new Map<string, { id: string; label: string }>();
export function resolveAutoCompactionProjectId(cwd: string): { id: string; label: string } {
  const root = resolve(cwd || process.cwd());
  const cached = projectIdentityCache.get(root);
  if (cached) return cached;
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000 }).trim();
    if (remote) {
      const normalized = remote.replace(/^git@github\.com:/i, "https://github.com/").replace(/^ssh:\/\/git@github\.com\//i, "https://github.com/").replace(/\.git$/i, "").replace(/\/$/, "").toLocaleLowerCase();
      const result = { id: `remote:${normalized}`, label: normalized.split("/").slice(-2).join("/") };
      projectIdentityCache.set(root, result);
      return result;
    }
  } catch {}
  const result = { id: `path:${root.replace(/\\/g, "/").toLocaleLowerCase()}`, label: root.split(/[\\/]/).filter(Boolean).at(-1) ?? root };
  projectIdentityCache.set(root, result);
  return result;
}
export function recordLearnedTaskPattern(cwd: string, command: string, durationMs: number, path = autoCompactionConfigPath()): AutoCompactionConfig {
  const config = readAutoCompactionConfig(path);
  if (!Number.isFinite(durationMs) || durationMs < config.learningDurationThresholdMs) return config;
  const value = normalizeTaskText(command); if (!value) return config;
  const project = resolveAutoCompactionProjectId(cwd);
  const entry = config.projects[project.id] ?? { label: project.label, taskPatterns: [] };
  if (entry.taskPatterns.some((item) => normalizeTaskPattern(item.value) === normalizeTaskPattern(value))) return config;
  entry.taskPatterns.push({ value, source: "learned" }); config.projects[project.id] = entry; return writeAutoCompactionConfig(config, path);
}
