import { getPiDeskConfigPath, readPiDeskConfigSync, updatePiDeskConfigSync } from "./pi-desk-config/store.ts";

export interface SupervisorTimeouts {
  toolNoProgressMs: number;
  modelNoProgressMs: number;
  waitingForInputMs: number;
  turnFinishedMs: number;
  blockedWaitMs: number;
  backgroundTaskNoProgressMs: number;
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

const MAX_TIMEOUT_MS = 24 * 60 * 60_000;
export type SupervisorTestMode = "off" | "standin" | "judge";
export type SupervisorTestIntervention = "steer" | "stop";
export interface SupervisorTestSettings {
  mode: SupervisorTestMode;
  intervention: SupervisorTestIntervention;
  overrideRefusals: boolean;
  testTimeoutMs: number;
}
export const DEFAULT_SUPERVISOR_TEST_SETTINGS: Readonly<SupervisorTestSettings> = Object.freeze({
  mode: "off", intervention: "stop", overrideRefusals: false, testTimeoutMs: 5_000,
});
const TEST_MODES: readonly SupervisorTestMode[] = ["off", "standin", "judge"];
const TEST_INTERVENTIONS: readonly SupervisorTestIntervention[] = ["steer", "stop"];
export const SUPERVISOR_TEST_MODE_TIMEOUT_MS = 5_000;
export const SUPERVISOR_TEST_MODE_MIN_TICK_MS = 1_000;
const WORK_WATCH_SHIPPED_MIN_TICK_MS = 15_000;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function normalize(value: unknown): SupervisorTimeouts {
  const source = record(value);
  const result = {} as SupervisorTimeouts;
  for (const key of Object.keys(DEFAULT_SUPERVISOR_TIMEOUTS) as (keyof SupervisorTimeouts)[]) {
    const candidate = source[key];
    result[key] = typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 && candidate <= MAX_TIMEOUT_MS
      ? Math.floor(candidate) : DEFAULT_SUPERVISOR_TIMEOUTS[key];
  }
  return result;
}
function normalizeTest(value: unknown): SupervisorTestSettings {
  const source = record(value);
  return {
    mode: TEST_MODES.includes(source.mode as SupervisorTestMode) ? source.mode as SupervisorTestMode : "off",
    intervention: TEST_INTERVENTIONS.includes(source.intervention as SupervisorTestIntervention) ? source.intervention as SupervisorTestIntervention : "stop",
    overrideRefusals: source.overrideRefusals === true,
    testTimeoutMs: typeof source.testTimeoutMs === "number" && Number.isInteger(source.testTimeoutMs) && source.testTimeoutMs >= 1_000 && source.testTimeoutMs <= MAX_TIMEOUT_MS ? source.testTimeoutMs : 5_000,
  };
}
function readSupervisorSection(path = getPiDeskConfigPath()): Record<string, unknown> {
  return record(readPiDeskConfigSync(path).supervisor);
}
export function isSupervisorTestMode(value: unknown): value is SupervisorTestMode { return TEST_MODES.includes(value as SupervisorTestMode); }
export function isSupervisorTestIntervention(value: unknown): value is SupervisorTestIntervention { return TEST_INTERVENTIONS.includes(value as SupervisorTestIntervention); }
export function overlaySupervisorTimeoutsForTest(timeouts: SupervisorTimeouts, mode: SupervisorTestMode, testTimeoutMs = SUPERVISOR_TEST_MODE_TIMEOUT_MS): SupervisorTimeouts {
  if (mode === "off") return timeouts;
  const result = {} as SupervisorTimeouts;
  for (const key of Object.keys(DEFAULT_SUPERVISOR_TIMEOUTS) as (keyof SupervisorTimeouts)[]) result[key] = testTimeoutMs;
  return result;
}
export function getSupervisorTimeoutsSync(): SupervisorTimeouts { return normalize(readSupervisorSection().timeouts); }
export function getSupervisorTimeoutsForTestSync(): SupervisorTimeouts {
  const section = readSupervisorSection();
  const test = normalizeTest(section.test);
  return overlaySupervisorTimeoutsForTest(normalize(section.timeouts), test.mode, test.testTimeoutMs);
}
export function getSupervisorTestSettingsSync(): SupervisorTestSettings { return normalizeTest(readSupervisorSection().test); }
export function getWorkWatchMinTickMsSync(): number {
  const test = getSupervisorTestSettingsSync();
  return test.mode === "off" ? WORK_WATCH_SHIPPED_MIN_TICK_MS : Math.min(SUPERVISOR_TEST_MODE_MIN_TICK_MS, test.testTimeoutMs);
}
export async function readSupervisorTestSettings(): Promise<SupervisorTestSettings> { return getSupervisorTestSettingsSync(); }
export async function writeSupervisorTestSettings(value: unknown): Promise<SupervisorTestSettings> {
  const normalized = normalizeTest(value);
  updatePiDeskConfigSync((config) => { config.supervisor = { ...config.supervisor, test: { ...normalized } }; });
  return normalized;
}
export function isSupervisorTestSettings(value: unknown): value is Partial<SupervisorTestSettings> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, candidate]) =>
    (key === "mode" && isSupervisorTestMode(candidate))
    || (key === "intervention" && isSupervisorTestIntervention(candidate))
    || (key === "overrideRefusals" && typeof candidate === "boolean")
    || (key === "testTimeoutMs" && typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 1_000 && candidate <= MAX_TIMEOUT_MS));
}
/**
 * The supervisor's budgets, stored beside the thresholds and read live at every decision.
 *
 * Kept out of the timeouts record on purpose: Test Mode overlays a five-second interval on **every**
 * key of the timeouts record, and a count of escalations is not a threshold to be overlaid.
 */
export interface SupervisorLimits {
  /**
   * Evaluator escalations one conversation may receive. One: an escalation is a round-trip, and the
   * watchdog re-asks about a run that is still hung, so the budget bounds a runaway evaluator, not the
   * supervisor's patience. The default is generous because a local model server spends minutes on one
   * inspection of a large transcript: 8 attempts were spent by the clock, not by judgement, on a worker
   * that stayed stuck for hours. A conversation whose model is served locally is exempt (see
   * `isLocalProviderModel`), so this budget governs hosted round-trips, where one attempt is seconds.
   */
  maxAttempts: number;
}

export const DEFAULT_SUPERVISOR_LIMITS: Readonly<SupervisorLimits> = Object.freeze({ maxAttempts: 38 });
const MAX_ATTEMPTS_LIMIT = 1000;

function normalizeLimits(value: unknown): SupervisorLimits {
  const source = record(value);
  const candidate = source.maxAttempts;
  return typeof candidate === "number" && Number.isInteger(candidate)
    && candidate >= 1 && candidate <= MAX_ATTEMPTS_LIMIT
    ? { maxAttempts: candidate }
    : { ...DEFAULT_SUPERVISOR_LIMITS };
}

export function getSupervisorLimitsSync(): SupervisorLimits { return normalizeLimits(readSupervisorSection().limits); }
export async function readSupervisorLimits(): Promise<SupervisorLimits> { return getSupervisorLimitsSync(); }
export async function writeSupervisorLimits(value: unknown): Promise<SupervisorLimits> {
  const normalized = normalizeLimits(value);
  updatePiDeskConfigSync((config) => { config.supervisor = { ...config.supervisor, limits: { ...normalized } }; });
  return normalized;
}
export function isSupervisorLimits(value: unknown): value is Partial<SupervisorLimits> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, candidate]) =>
    key === "maxAttempts" && typeof candidate === "number" && Number.isInteger(candidate)
      && candidate >= 1 && candidate <= MAX_ATTEMPTS_LIMIT);
}

export async function readSupervisorTimeouts(): Promise<SupervisorTimeouts> { return getSupervisorTimeoutsSync(); }
export async function writeSupervisorTimeouts(value: unknown): Promise<SupervisorTimeouts> {
  const normalized = normalize(value);
  updatePiDeskConfigSync((config) => { config.supervisor = { ...config.supervisor, timeouts: { ...normalized } }; });
  return normalized;
}
export function isSupervisorTimeouts(value: unknown): value is Partial<SupervisorTimeouts> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, candidate]) =>
    key in DEFAULT_SUPERVISOR_TIMEOUTS && typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 0 && candidate <= MAX_TIMEOUT_MS);
}
