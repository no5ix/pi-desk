import { getPiDeskConfigPath, readPiDeskConfigSync, updatePiDeskConfigSync } from "./pi-desk-config/store.ts";

export interface SubagentSettings {
  builtInEnabled: boolean;
  disabledBuiltIns: string[];
  maxConcurrent: number;
}
export const DEFAULT_SUBAGENT_MAX_CONCURRENT = 10;
export const MAX_SUBAGENT_MAX_CONCURRENT = 32;

function readMaxConcurrent(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_SUBAGENT_MAX_CONCURRENT ? value : DEFAULT_SUBAGENT_MAX_CONCURRENT;
}
function readDisabledBuiltIns(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const name = entry.trim(), key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key); names.push(name);
  }
  return names;
}
function stored(path = getPiDeskConfigPath()): Record<string, unknown> {
  const value = readPiDeskConfigSync(path).subagents;
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function value(path = getPiDeskConfigPath()): SubagentSettings {
  const current = stored(path);
  return { builtInEnabled: current.builtInEnabled === true, disabledBuiltIns: readDisabledBuiltIns(current.disabledBuiltIns), maxConcurrent: readMaxConcurrent(current.maxConcurrent) };
}
export function getSubagentSettingsPath(): string { return getPiDeskConfigPath(); }
export function readSubagentSettings(settingsPath = getPiDeskConfigPath()): SubagentSettings { return value(settingsPath); }
export function disabledBuiltInSubagents(settingsPath = getPiDeskConfigPath()): ReadonlySet<string> {
  try { return new Set(value(settingsPath).disabledBuiltIns.map((name) => name.toLowerCase())); } catch { return new Set(); }
}
export function isBuiltInSubagentsEnabled(settingsPath = getPiDeskConfigPath()): boolean {
  try { return value(settingsPath).builtInEnabled; } catch { return false; }
}
export function writeBuiltInSubagentsEnabled(enabled: boolean, settingsPath = getPiDeskConfigPath()): SubagentSettings {
  updatePiDeskConfigSync((config) => { config.subagents = { ...config.subagents, builtInEnabled: enabled }; }, settingsPath);
  return value(settingsPath);
}
export function writeDisabledBuiltInSubagent(name: string, disabled: boolean, settingsPath = getPiDeskConfigPath()): SubagentSettings {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Sub-agent name is required");
  updatePiDeskConfigSync((config) => {
    const current = readDisabledBuiltIns(config.subagents?.disabledBuiltIns);
    const key = trimmed.toLowerCase();
    const exists = current.some((entry) => entry.toLowerCase() === key);
    const next = disabled ? (exists ? current : [...current, trimmed]) : current.filter((entry) => entry.toLowerCase() !== key);
    config.subagents = { ...config.subagents, disabledBuiltIns: next };
  }, settingsPath);
  return value(settingsPath);
}
export function writeSubagentMaxConcurrent(maxConcurrent: number, settingsPath = getPiDeskConfigPath()): SubagentSettings {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > MAX_SUBAGENT_MAX_CONCURRENT) {
    throw new Error(`maxConcurrent must be an integer between 1 and ${MAX_SUBAGENT_MAX_CONCURRENT}`);
  }
  updatePiDeskConfigSync((config) => { config.subagents = { ...config.subagents, maxConcurrent }; }, settingsPath);
  return value(settingsPath);
}
