import { existsSync, readFileSync } from "node:fs";
import { getGlobalSettingsPath, readGlobalSettings, updateGlobalSettings } from "./global-settings-file.ts";

export interface SupervisorTimeouts {
  toolNoProgressMs: number;
  modelNoProgressMs: number;
  waitingForInputMs: number;
  turnFinishedMs: number;
  blockedWaitMs: number;
  /**
   * Silence from a running background task that opens the evaluator.
   *
   * A background task is work the conversation is waiting on and cannot see inside: the extension's
   * registry reports its state, and the app's only progress evidence is that state changing (the task's
   * ids, its output bytes). A task that keeps writing is working; a task that has said nothing for this
   * long is the conversation's whole job sitting still, so the evaluator reads the transcript and says
   * what the worker should do. `0` — the default — leaves it alone: the reader's own patience, like the
   * blocked marker's window.
   */
  backgroundTaskNoProgressMs: number;
  /**
   * How long a subagent may take to report back before the evaluator inspects the worker.
   *
   * The clock runs from the run's dispatch to the report reaching the worker, and it also covers the gap
   * after the child finished: a run whose result the parent has not taken is a worker waiting on a report
   * that exists. `0` — the default — disables it.
   */
  subagentNoReportMs: number;
}

export const DEFAULT_SUPERVISOR_TIMEOUTS: Readonly<SupervisorTimeouts> = Object.freeze({
  toolNoProgressMs: 10 * 60_000,
  modelNoProgressMs: 5 * 60_000,
  waitingForInputMs: 2 * 60_000,
  turnFinishedMs: 30_000,
  blockedWaitMs: 0,
  backgroundTaskNoProgressMs: 0,
  subagentNoReportMs: 0,
});

const SETTINGS_KEY = "supervisorTimeouts";
const MAX_TIMEOUT_MS = 24 * 60 * 60_000;

function normalize(value: unknown): SupervisorTimeouts {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const result = {} as SupervisorTimeouts;
  for (const key of Object.keys(DEFAULT_SUPERVISOR_TIMEOUTS) as (keyof SupervisorTimeouts)[]) {
    const candidate = record[key];
    result[key] = typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 && candidate <= MAX_TIMEOUT_MS
      ? Math.floor(candidate) : DEFAULT_SUPERVISOR_TIMEOUTS[key];
  }
  return result;
}

/** Atomic settings.json read for the 15-second runtime watchdog; malformed values fall back safely. */
export function getSupervisorTimeoutsSync(): SupervisorTimeouts {
  const path = getGlobalSettingsPath();
  if (!existsSync(path)) return { ...DEFAULT_SUPERVISOR_TIMEOUTS };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
    return normalize(parsed[SETTINGS_KEY]);
  } catch { return { ...DEFAULT_SUPERVISOR_TIMEOUTS }; }
}

export async function readSupervisorTimeouts(): Promise<SupervisorTimeouts> {
  return readGlobalSettings(getGlobalSettingsPath(), (settings) => normalize(settings[SETTINGS_KEY]));
}

export async function writeSupervisorTimeouts(value: unknown): Promise<SupervisorTimeouts> {
  const normalized = normalize(value);
  await updateGlobalSettings(getGlobalSettingsPath(), (settings) => { settings[SETTINGS_KEY] = normalized; });
  return normalized;
}

export function isSupervisorTimeouts(value: unknown): value is Partial<SupervisorTimeouts> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, candidate]) =>
    key in DEFAULT_SUPERVISOR_TIMEOUTS && typeof candidate === "number" && Number.isInteger(candidate)
      && candidate >= 0 && candidate <= MAX_TIMEOUT_MS);
}