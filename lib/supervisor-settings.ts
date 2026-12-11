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
const TEST_SETTINGS_KEY = "supervisorTestMode";
const MAX_TIMEOUT_MS = 24 * 60 * 60_000;

/**
 * Test Mode: the supervisor's own dress rehearsal.
 *
 * The supervisor is a three-part machine — the coordinator that notices, the evaluator that reads the
 * conversation, and the coordinator's hands that act on the verdict — and on a normal setting its parts
 * only ever meet at the reader's own thresholds, minutes apart, with a judge whose answer nobody can
 * predict. So the whole workflow is untestable on purpose: a reader who wants to see "a silent tool call
 * opens an evaluator that ends the run and hands the worker the next step" has to arrange a real hung
 * process and wait ten minutes for a watchdog to agree.
 *
 * Test Mode is the one switch that makes the machine observable. It **overlays one configurable threshold**
 * (never rewriting the saved numbers: the reader's real patience is untouched, and off puts it back),
 * drops the work watches' 15-second floor so the configured threshold is measurable, and chooses who answers the
 * evaluator's brief:
 *
 * - `"off"` — the shipped supervisor. Nothing of this mode is visible.
 * - `"standin"` — the app answers the brief with a forced `BLOCKED` and its own next step, **in a real
 *   evaluator session** the reader can open. Only the model's round-trip is replaced: the session, the
 *   pair, the row, the verdict's delivery, and the coordinator's stop all stay the real ones. This is the
 *   mode that tests the coordinator's hands.
 * - `"judge"` — the real evaluator model answers, and the brief tells it this is a test: decide
 *   `BLOCKED` and write the next step. The judge is real, its instructions for this exercise are not the
 *   reader's problem — the row says which mode opened it.
 *
 * Global by design, and loud: a Test Mode intervention is stamped `Test` in the conversation, in the
 * evaluator's title and in the runtime's log, because a stop that looks like the supervisor's own decision
 * is a fact the reader would carry away wrong.
 */
export type SupervisorTestMode = "off" | "standin" | "judge";

/** What a Test Mode verdict asks the coordinator to do: deliver the prompt, and stop the stuck thing. */
export type SupervisorTestIntervention = "steer" | "stop";

export interface SupervisorTestSettings {
  mode: SupervisorTestMode;
  /**
   * `"stop"` (the default) is what the four test scenarios are about: a stalled run is ended, a silent
   * background task is stopped, a child that will not report is stopped, and the evaluator's prompt is the
   * worker's next prompt. `"steer"` leaves every run, task and child running and only delivers the words —
   * the mode for reading the evaluator's answer without the intervention.
   */
  intervention: SupervisorTestIntervention;
  /**
   * Allow the stops the real coordinator would refuse: its per-conversation budget, and the gates it
   * enforces because a reader set them. Off, a Test Mode stop answers the budget like the real supervisor
   * does — the budget's refusal is the supervisor's behaviour, and worth seeing. On, the exercise is not
   * interrupted by it, which is what a run of four scenarios in a row needs.
   */
  overrideRefusals: boolean;
  /** Shared threshold applied to every supervisor watch while Test Mode is on. */
  testTimeoutMs: number;
}

export const DEFAULT_SUPERVISOR_TEST_SETTINGS: Readonly<SupervisorTestSettings> = Object.freeze({
  mode: "off",
  intervention: "stop",
  overrideRefusals: false,
  testTimeoutMs: 5_000,
} satisfies SupervisorTestSettings);

const TEST_MODES: readonly SupervisorTestMode[] = ["off", "standin", "judge"];
const TEST_INTERVENTIONS: readonly SupervisorTestIntervention[] = ["steer", "stop"];

/**
 * Every supervisor threshold, while Test Mode is on.
 *
 * Five seconds: long enough that a working tool, a streaming model, a writing task and a running child are
 * all still untouched (the same silence rules decide, on the same facts), short enough that the reader who
 * started a hung command, a blocked marker, a silent task and a quiet subagent sees all four escalations in
 * one sitting.
 */
export const SUPERVISOR_TEST_MODE_TIMEOUT_MS = 5_000;

/**
 * The work watches' cadence while Test Mode is on. The shipped floor is the task card's own poll
 * (`WORK_WATCH_MIN_TICK_MS`, 15 seconds), which is longer than the test threshold — a 5-second task
 * silence watched on a 15-second clock never fires.
 */
export const SUPERVISOR_TEST_MODE_MIN_TICK_MS = 1_000;

/** The shipped work-watch floor, restated beside its Test Mode pair so the two numbers are read together. */
const WORK_WATCH_SHIPPED_MIN_TICK_MS = 15_000;

export function isSupervisorTestMode(value: unknown): value is SupervisorTestMode {
  return TEST_MODES.includes(value as SupervisorTestMode);
}

export function isSupervisorTestIntervention(value: unknown): value is SupervisorTestIntervention {
  return TEST_INTERVENTIONS.includes(value as SupervisorTestIntervention);
}

function normalizeTest(value: unknown): SupervisorTestSettings {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    mode: isSupervisorTestMode(record.mode) ? record.mode : DEFAULT_SUPERVISOR_TEST_SETTINGS.mode,
    intervention: isSupervisorTestIntervention(record.intervention)
      ? record.intervention : DEFAULT_SUPERVISOR_TEST_SETTINGS.intervention,
    overrideRefusals: record.overrideRefusals === true,
    testTimeoutMs: typeof record.testTimeoutMs === "number" && Number.isInteger(record.testTimeoutMs)
      && record.testTimeoutMs >= 1_000 && record.testTimeoutMs <= MAX_TIMEOUT_MS
      ? record.testTimeoutMs : DEFAULT_SUPERVISOR_TEST_SETTINGS.testTimeoutMs,
  };
}

/** One parse of the settings file for both supervisor keys; a malformed file reads as both defaults. */
function readSettingsRecord(): Record<string, unknown> {
  const path = getGlobalSettingsPath();
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

/**
 * The thresholds **as the app must act on them right now**: the reader's saved numbers with Test Mode's
 * overlay on top. Every runtime reader goes through this and never through `getSupervisorTimeoutsSync`,
 * because the point of the overlay is that the saved patience is never rewritten — switching Test Mode off
 * puts the reader's own numbers back, in the same file, untouched.
 */
export function overlaySupervisorTimeoutsForTest(
  timeouts: SupervisorTimeouts,
  mode: SupervisorTestMode,
  testTimeoutMs = SUPERVISOR_TEST_MODE_TIMEOUT_MS,
): SupervisorTimeouts {
  if (mode === "off") return timeouts;
  const testMs = testTimeoutMs;
  const overlaid = {} as SupervisorTimeouts;
  for (const key of Object.keys(DEFAULT_SUPERVISOR_TIMEOUTS) as (keyof SupervisorTimeouts)[]) {
    overlaid[key] = testMs;
  }
  return overlaid;
}

/** The saved thresholds, unoverlayed: the numbers the settings page shows and the reader set. */
export function getSupervisorTimeoutsSync(): SupervisorTimeouts {
  return normalize(readSettingsRecord()[SETTINGS_KEY]);
}

/** The thresholds the watchdogs and watches act on, Test Mode overlay included. */
export function getSupervisorTimeoutsForTestSync(): SupervisorTimeouts {
  const record = readSettingsRecord();
  const test = normalizeTest(record[TEST_SETTINGS_KEY]);
  return overlaySupervisorTimeoutsForTest(normalize(record[SETTINGS_KEY]), test.mode, test.testTimeoutMs);
}

export function getSupervisorTestSettingsSync(): SupervisorTestSettings {
  return normalizeTest(readSettingsRecord()[TEST_SETTINGS_KEY]);
}

/** The cadence the work watches re-arm on: the shipped floor, lowered for Test Mode's short thresholds. */
export function getWorkWatchMinTickMsSync(): number {
  const test = getSupervisorTestSettingsSync();
  return test.mode === "off" ? WORK_WATCH_SHIPPED_MIN_TICK_MS : Math.min(SUPERVISOR_TEST_MODE_MIN_TICK_MS, test.testTimeoutMs);
}

export async function readSupervisorTestSettings(): Promise<SupervisorTestSettings> {
  return readGlobalSettings(getGlobalSettingsPath(), (settings) => normalizeTest(settings[TEST_SETTINGS_KEY]));
}

export async function writeSupervisorTestSettings(value: unknown): Promise<SupervisorTestSettings> {
  const normalized = normalizeTest(value);
  await updateGlobalSettings(getGlobalSettingsPath(), (settings) => { settings[TEST_SETTINGS_KEY] = normalized; });
  return normalized;
}

/** The PUT body's guard: a subset of the Test Mode fields, each one's own value set. */
export function isSupervisorTestSettings(value: unknown): value is Partial<SupervisorTestSettings> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, candidate]) =>
    (key === "mode" && isSupervisorTestMode(candidate))
    || (key === "intervention" && isSupervisorTestIntervention(candidate))
    || (key === "overrideRefusals" && typeof candidate === "boolean")
    || (key === "testTimeoutMs" && typeof candidate === "number" && Number.isInteger(candidate)
      && candidate >= 1_000 && candidate <= MAX_TIMEOUT_MS));
}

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