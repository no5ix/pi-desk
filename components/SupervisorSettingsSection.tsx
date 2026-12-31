"use client";

import { useEffect, useMemo, useState } from "react";
import { AppSelect } from "./AppSelect";
import { ConfigButton, ConfigSaveButton, ConfigSwitch } from "./SettingsUi";

/** The supervisor's Test Mode, as the settings route answers it. Mirrors lib/supervisor-settings.ts. */
type TestMode = "off" | "standin" | "judge";
type TestIntervention = "steer" | "stop";
type TestState = { mode: TestMode; intervention: TestIntervention; overrideRefusals: boolean; testTimeoutMs: number };
const TEST_OFF: TestState = { mode: "off", intervention: "stop", overrideRefusals: false, testTimeoutMs: 5000 };
const MODE_OPTIONS = [
  { value: "off", label: "Off — the supervisor at your own thresholds" },
  { value: "standin", label: "Stand-in judge — the app answers the brief" },
  { value: "judge", label: "Real judge — the evaluator is told it is a test" },
];
const INTERVENTION_OPTIONS = [
  { value: "stop", label: "Stop the stuck thing, then send the prompt" },
  { value: "steer", label: "Send the prompt, end nothing" },
];

function testStateOf(value: unknown): TestState {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const mode = record.mode === "standin" || record.mode === "judge" || record.mode === "off" ? record.mode as TestMode : "off";
  const intervention = record.intervention === "steer" ? "steer" : "stop";
  const testTimeoutMs = typeof record.testTimeoutMs === "number" && Number.isInteger(record.testTimeoutMs)
    && record.testTimeoutMs >= 1000 && record.testTimeoutMs <= 86_400_000 ? record.testTimeoutMs : TEST_OFF.testTimeoutMs;
  return { mode, intervention, overrideRefusals: record.overrideRefusals === true, testTimeoutMs };
}

type Values = { toolNoProgressMs: number; modelNoProgressMs: number; waitingForInputMs: number; turnFinishedMs: number; blockedWaitMs: number; backgroundTaskNoProgressMs: number; subagentNoReportMs: number };
const KEYS: (keyof Values)[] = ["toolNoProgressMs", "modelNoProgressMs", "waitingForInputMs", "turnFinishedMs", "blockedWaitMs", "backgroundTaskNoProgressMs", "subagentNoReportMs"];
const FIELDS: { key: keyof Values; label: string; description: string }[] = [
  { key: "toolNoProgressMs", label: "No progress during a tool call", description: "Silence before escalating a tool call to the evaluator." },
  { key: "modelNoProgressMs", label: "No progress during a model request", description: "Silence before escalating a model request to the evaluator." },
  { key: "waitingForInputMs", label: "Worker waiting for user input", description: "How long a blocking input request waits before evaluator escalation." },
  { key: "turnFinishedMs", label: "Worker finishes a turn", description: "Delay before checking a finished worker turn." },
  { key: "blockedWaitMs", label: "Blocked marker: wait for user", description: "Set a positive delay to enable automatic evaluator assistance after [PI_SUPERVISOR_BLOCKED]. Use 0 to disable automatic assistance." },
  { key: "backgroundTaskNoProgressMs", label: "No progress during a Background Task", description: "Set a positive delay to enable automatic evaluator assistance while a background task of this conversation has said nothing for that long — no new task, no more output. A task that keeps writing is working, and the clock restarts. Use 0 to leave long tasks alone." },
  { key: "subagentNoReportMs", label: "No report from a Subagent", description: "Set a positive delay to enable automatic evaluator assistance while a subagent of this conversation has sent no report back for that long — including a child that finished while the worker never took its result. Use 0 to leave subagents alone." },
];
const MAX_SECONDS = 86400;
/** The evaluator escalation budget: the same bounds the route and the saved record accept. */
const MAX_ATTEMPTS = 1000;
const DEFAULT_ATTEMPTS = 38;
const asSeconds = (value: number) => String(Math.round(value / 1000));
const draftOf = (values: Values) =>
  Object.fromEntries(KEYS.map((key) => [key, asSeconds(values[key])])) as Record<keyof Values, string>;

export function SupervisorSettingsSection() {
  const [values, setValues] = useState<Values | null>(null);
  const [draft, setDraft] = useState<Record<keyof Values, string>>(draftOf({
    toolNoProgressMs: 600000, modelNoProgressMs: 300000, waitingForInputMs: 120000, turnFinishedMs: 30000, blockedWaitMs: 0,
    backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0,
  }));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<TestState | null>(null);
  const [testPending, setTestPending] = useState<TestState | null>(null);
  const [testTimeoutDraft, setTestTimeoutDraft] = useState("5");
  const [testError, setTestError] = useState<string | null>(null);
  // The evaluator escalation budget: a count, not an interval, so it lives beside the thresholds and
  // is written through its own route. The draft is the reader's number; the saved value is the server's.
  const [maxAttempts, setMaxAttempts] = useState<number | null>(null);
  const [attemptsDraft, setAttemptsDraft] = useState(String(DEFAULT_ATTEMPTS));
  const [attemptsError, setAttemptsError] = useState<string | null>(null);
  // The Save plate's success flash, the Models footer's design: the button turns green
  // with a check for two seconds, while the status line keeps the fuller sentence.
  const [savedOk, setSavedOk] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/supervisor/settings").then(async (response) => {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json() as Promise<Values>;
    }).then((data) => {
      if (cancelled) return;
      setValues(data);
      setDraft(draftOf(data));
    }).catch((cause) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    // Test Mode is read beside the thresholds; edits stay local until Save, and the plate shows the truth of the
    // moment it opens. A read that fails says so and shows Off — the safe position is the shipped one, and a
    // plate that silently displayed Off while the file said otherwise would be a Test Mode the reader was
    // not running.
    void fetch("/api/supervisor/test-mode").then(async (response) => {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json();
    }).then((data) => {
      if (cancelled) return;
      const next = testStateOf(data);
      setTest(next);
      setTestTimeoutDraft(String(Math.round(next.testTimeoutMs / 1000)));
    }).catch((cause) => {
      if (cancelled) return;
      setTest(TEST_OFF);
      setTestError("Test Mode settings could not be read" + (cause instanceof Error ? " (" + cause.message + ")" : "") + "; the plate shows Off.");
    });
    // The escalation budget is read beside the thresholds. A read that fails shows the shipped number
    // and says so: a silent default would let the reader save a value they never chose.
    void fetch("/api/supervisor/limits").then(async (response) => {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json() as Promise<{ maxAttempts: number }>;
    }).then((data) => {
      if (cancelled) return;
      setMaxAttempts(data.maxAttempts);
      setAttemptsDraft(String(data.maxAttempts));
    }).catch((cause) => {
      if (cancelled) return;
      setMaxAttempts(DEFAULT_ATTEMPTS);
      setAttemptsDraft(String(DEFAULT_ATTEMPTS));
      setAttemptsError("The escalation budget could not be read"
        + (cause instanceof Error ? " (" + cause.message + ")" : "") + "; the row shows the shipped 38.");
    });
    return () => { cancelled = true; };
  }, []);

  const loaded = values !== null;
  const saved = useMemo(() => (values ? draftOf(values) : null), [values]);
  const attemptsDirty = maxAttempts !== null && attemptsDraft.trim() !== String(maxAttempts);
  const dirty = (saved !== null && KEYS.some((key) => draft[key] !== saved[key])) || attemptsDirty;

  /** Unsaved Test Mode edits: a held local state or a threshold number the server has not been given. */
  const testDirty = test !== null && (testPending !== null
    || testTimeoutDraft !== String(Math.round(test.testTimeoutMs / 1000)));

  /** The row that holds a value the server would refuse, so Save can name it and stay put. */
  const invalid = useMemo(() => FIELDS.find(({ key }) => {
    const parsed = Number(draft[key]);
    return !/^\d+$/.test(draft[key].trim()) || !Number.isInteger(parsed) || parsed < 0 || parsed > MAX_SECONDS;
  }), [draft]);

  function discard() {
    if (!saved) return;
    setDraft(saved);
    setAttemptsDraft(maxAttempts === null ? String(DEFAULT_ATTEMPTS) : String(maxAttempts));
    setAttemptsError(null);
    setNote(null);
    setError(null);
    if (test !== null) {
      setTestPending(null);
      setTestTimeoutDraft(String(Math.round(test.testTimeoutMs / 1000)));
    }
  }

  /**
   * Hold one Test Mode field locally. Nothing here reaches the server until Save writes it, so a
   * rehearsal that was never saved changes no supervisor decision — and it never touches the
   * thresholds above it, which stay the reader's own numbers ready to be lived by again the moment
   * Test Mode is off.
   */
  function updateTestPending(part: Partial<TestState>) {
    if (test === null) return;
    setTestPending((current) => ({ ...(current ?? test), ...part }));
    setTestError(null);
  }

  async function save() {
    if (!loaded || busy) return;
    if (invalid) {
      setError(`Enter a whole number of seconds from 0 to ${MAX_SECONDS} for "${invalid.label}".`);
      return;
    }
    let testTimeoutMs: number | null = null;
    if (test !== null && testDirty) {
      const seconds = Number(testTimeoutDraft.trim());
      if (!/^[0-9]+$/.test(testTimeoutDraft.trim()) || !Number.isInteger(seconds) || seconds < 1 || seconds > 86400) {
        setTestError("Enter a whole number of seconds from 1 to 86400.");
        return;
      }
      testTimeoutMs = seconds * 1000;
    }
    let maxAttemptsValue: number | null = null;
    if (maxAttempts !== null && attemptsDirty) {
      const value = Number(attemptsDraft.trim());
      if (!/^[0-9]+$/.test(attemptsDraft.trim()) || !Number.isInteger(value) || value < 1 || value > MAX_ATTEMPTS) {
        setAttemptsError(`Enter a whole number of escalations from 1 to ${MAX_ATTEMPTS}.`);
        return;
      }
      maxAttemptsValue = value;
    }
    setBusy(true);
    setError(null);
    setNote(null);
    setTestError(null);
    setAttemptsError(null);
    setSavedOk(false);
    try {
      if (dirty) {
        const body = Object.fromEntries(KEYS.map((key) => [key, Number(draft[key]) * 1000]));
        const response = await fetch("/api/supervisor/settings", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "HTTP " + response.status);
        const next = data as Values;
        setValues(next);
        setDraft(draftOf(next));
        setNote("Saved. Active sessions pick the thresholds up on their next watchdog check.");
      }
      if (maxAttemptsValue !== null) {
        const response = await fetch("/api/supervisor/limits", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ maxAttempts: maxAttemptsValue }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "HTTP " + response.status);
        const savedAttempts = typeof data?.maxAttempts === "number" ? data.maxAttempts : maxAttemptsValue;
        setMaxAttempts(savedAttempts);
        setAttemptsDraft(String(savedAttempts));
        setNote("Saved. The supervisor applies the escalation budget from its next escalation.");
      }
      if (testTimeoutMs !== null) {
        const response = await fetch("/api/supervisor/test-mode", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...(testPending ?? {}), testTimeoutMs }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "HTTP " + response.status);
        const next = testStateOf(data);
        setTest(next);
        setTestPending(null);
        setTestTimeoutDraft(String(Math.round(next.testTimeoutMs / 1000)));
        setNote("Saved. The supervisor picks the Test Mode changes up on its next check.");
      }
      setSavedOk(true);
      setTimeout(() => setSavedOk(false), 2000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const status = !loaded
    ? "Loading…"
    : error
      ? error
      : dirty
        ? "Unsaved changes — Save to apply them."
        : note ?? "Every threshold matches what is saved.";

  const effectiveTest = testPending ?? test;
  const testOn = effectiveTest !== null && effectiveTest.mode !== "off";
  const testSeconds = effectiveTest ? Math.max(1, Math.round(effectiveTest.testTimeoutMs / 1000)) : 5;
  const testStatus = test === null
    ? "Loading…"
    : testError
      ? testError
      : testDirty
        ? "Test Mode changes are held locally — press Save to make them live. Nothing here takes effect until then."
        : testOn
          ? `Test Mode is on: every threshold is watched at ${String(testSeconds)} seconds, and the numbers you saved above are untouched — Off puts them back.`
            + (effectiveTest.mode === "standin"
              ? " The app answers the evaluator's brief itself, inside a real evaluator session you can open."
              : " The real evaluator answers, and its brief says this is a test.")
            + (effectiveTest.intervention === "stop"
              ? " It ends the stalled run, stops the silent task and stops the child that will not report, then sends the prompt."
              : " It sends the prompt and ends nothing.")
            + (effectiveTest.overrideRefusals ? " Stop budgets are lifted for the length of the run of scenarios." : "")
          : "Test Mode is off: the supervisor works at the thresholds above.";

  return (
    <section className="settings-general-section supervisor-settings-section">
      <h3 className="settings-general-heading">Pi Supervisor timeouts</h3>
      <p className="settings-general-description">Set each threshold in seconds. Use 0 to disable that timeout. A positive blocked-marker delay explicitly enables automatic evaluator assistance, as do the two work thresholds: a background task that stops making progress, and a subagent that stops reporting back. Nothing is written until you press Save.</p>
      <div className="settings-option-list">
        {FIELDS.map(({ key, label, description }) => (
          <label className="remote-access-step" key={key}>
            <span className="settings-option-title">{label}</span>
            <span className="settings-option-hint">{description}</span>
            <span className="supervisor-timeout-field">
              <input
                id={"supervisor-timeout-" + key}
                className="mcp-add-input"
                type="number"
                min={0}
                max={MAX_SECONDS}
                step={1}
                inputMode="numeric"
                value={draft[key]}
                disabled={!loaded || busy}
                onChange={(event) => { setDraft((current) => ({ ...current, [key]: event.target.value })); setNote(null); }}
              />
              <span className="supervisor-timeout-unit">seconds</span>
            </span>
          </label>
        ))}
        <label className="remote-access-step">
          <span className="settings-option-title">Evaluator escalation limit</span>
          <span className="settings-option-hint">
            How many times one conversation may be sent to an evaluator for judgement while it is stuck
            or blocked. A conversation whose model is served by a local model server is exempt: one
            inspection of a large transcript costs it minutes, so this budget of hosted round-trips would
            be spent by the clock and the worker would be left unsupervised.
          </span>
          <span className="supervisor-timeout-field">
            <input
              id="supervisor-max-attempts"
              className="mcp-add-input"
              type="number"
              min={1}
              max={MAX_ATTEMPTS}
              step={1}
              inputMode="numeric"
              value={attemptsDraft}
              disabled={maxAttempts === null || busy}
              onChange={(event) => { setAttemptsDraft(event.target.value); setNote(null); setAttemptsError(null); }}
            />
            <span className="supervisor-timeout-unit">escalations</span>
          </span>
          {attemptsError && (
            <span className="settings-option-hint settings-general-error" role="status">{attemptsError}</span>
          )}
        </label>
        <div className="supervisor-test-mode-block">
          <span className="supervisor-test-mode-head">
            <span className="settings-option-title">Test Mode</span>
            {testOn && <span className="supervisor-test-mode-flag">Test</span>}
          </span>
          <span className="settings-option-hint">
            Run the whole supervisor on purpose — a tool call that stops, a blocked marker nobody answers, a
            subagent that sends no report, a background task that goes quiet. Each one opens an evaluator on
            this switch, and the coordinator acts on its verdict in the conversation. Nothing here rewrites
            the thresholds above.
          </span>
          <AppSelect
            aria-label="Test Mode"
            className="supervisor-test-mode-select"
            value={effectiveTest?.mode ?? "off"}
            disabled={test === null || busy}
            options={MODE_OPTIONS}
            onValueChange={(mode) => updateTestPending({ mode: mode as TestMode })}
          />
          {testOn && (
          <div className="remote-access-step">
            <label className="settings-option-title" htmlFor="supervisor-test-timeout">Test threshold</label>
            <span className="settings-option-hint">Apply this interval to every supervisor threshold while Test Mode is on. The saved production thresholds above are not changed. Use a whole number from 1 to 86400 seconds.</span>
            <span className="supervisor-timeout-field">
              <input id="supervisor-test-timeout" className="mcp-add-input" type="number" min={1} max={86400} step={1} inputMode="numeric" value={testTimeoutDraft} disabled={test === null || busy} onChange={(event) => { setTestTimeoutDraft(event.target.value); setTestError(null); }} />
              <span className="supervisor-timeout-unit">seconds</span>
            </span>
          </div>
          )}
          {testOn && (
            <label className="remote-access-step">
              <span className="settings-option-title">Intervention</span>
              <span className="settings-option-hint">
                Stop ends a stalled run, stops a silent background task and stops a child that will not
                report, and the prompt written by the evaluator becomes the next prompt for the worker. Steer
                sends that prompt and ends nothing.
              </span>
              <AppSelect
                aria-label="Test Mode intervention"
                className="supervisor-test-mode-select"
                value={effectiveTest?.intervention ?? "stop"}
                disabled={busy}
                options={INTERVENTION_OPTIONS}
                onValueChange={(intervention) => updateTestPending({ intervention: intervention as TestIntervention })}
              />
            </label>
          )}
          {testOn && (
            <div className="remote-access-step">
              <span className="settings-option-title">Allow stops the supervisor would refuse</span>
              <span className="settings-option-hint" id="supervisor-test-override-hint">
                Every conversation has a stop budget, so a run of four scenarios answers the threshold once
                and then leaves the rest to the reader. This lets the run continue past the budgets. The
                machine-wide kill switches (PI_WEB_SUPERVISOR_MAX_ABORTS=0, PI_WEB_SUPERVISOR_MAX_WORK_STOPS=0)
                are never lifted.
              </span>
              <ConfigSwitch
                checked={effectiveTest?.overrideRefusals === true}
                label="Allow stops the supervisor would refuse"
                describedBy="supervisor-test-override-hint"
                loading={busy}
                disabled={test === null}
                onChange={(checked) => updateTestPending({ overrideRefusals: checked })}
              />
            </div>
          )}
          <span className={testError ? "supervisor-test-mode-status settings-general-error" : "supervisor-test-mode-status settings-option-hint"} role="status" aria-live="polite">{testStatus}</span>
        </div>
        <span className={error ? "supervisor-settings-status settings-general-error" : "supervisor-settings-status settings-option-hint"} role="status" aria-live="polite">{status}</span>
        <div className="settings-action-group">
          <ConfigSaveButton className="settings-option-action" disabled={!loaded || busy || (!dirty && !testDirty)} saving={busy} saved={savedOk} onClick={() => void save()} />
          {dirty && (
            <ConfigButton className="settings-option-action" variant="secondary" disabled={busy} onClick={discard}>
              Discard
            </ConfigButton>
          )}
        </div>
      </div>
    </section>
  );
}
