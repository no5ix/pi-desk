import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * The Test Mode plate in Settings › Supervisor.
 *
 * The plate is a source-shape test because the two things that matter are structural, and both are the kind
 * a later edit loses. It **applies on change**, in its own write: a Test Mode that joined the Save/Discard
 * dirty state would be a rehearsal a reader starts by pressing Save for the thresholds, and a reader who
 * pressed Discard would be told their rehearsal was thrown away. And it sits **above the Save row**, where
 * the user asked for it, so the plate that describes the mode's effect is read before the button that writes
 * the thresholds.
 *
 * The rest is the visible promise: a `Test` flag while the mode is on (an intervention that reads as the
 * supervisor's own decision is a fact the next reader of the transcript carries away wrong), and the sentence
 * that says the saved thresholds are untouched.
 */

const section = readFileSync(new URL("./SupervisorSettingsSection.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const route = readFileSync(new URL("../app/api/supervisor/test-mode/route.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const limitsRoute = readFileSync(new URL("../app/api/supervisor/limits/route.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

const plateStart = section.indexOf("supervisor-test-mode-block");
const statusStart = section.indexOf("{status}");
const saveStart = section.indexOf("onClick={() => void save()}");

test("the evaluator escalation budget is a row in the same panel, written on its own route", () => {
  assert.match(section, /id="supervisor-max-attempts"/,
    "the reader asked for the attempts limit in Settings \u203a Pi Supervisor: it is a row beside the thresholds");
  assert.match(section, /fetch\("\/api\/supervisor\/limits", \{[\s\S]*?method: "PUT"/,
    "the budget is written through its own route: the thresholds route validates only intervals, and a body that mixes them is a write that refuses itself");
  assert.match(section, /const attemptsDirty = maxAttempts !== null && attemptsDraft\.trim\(\) !== String\(maxAttempts\);/,
    "the row is dirty only against the number the server has");
  assert.match(section, /const dirty = \(saved !== null && KEYS\.some\(\(key\) => draft\[key\] !== saved\[key\]\)\) \|\| attemptsDirty;/,
    "and it rides the panel's one Save, so nothing sits unsaved under a button that looks idle");
  assert.match(section, /setAttemptsDraft\(maxAttempts === null \? String\(DEFAULT_ATTEMPTS\) : String\(maxAttempts\)\);/,
    "Discard takes the budget back with the thresholds");
  assert.match(section, /value < 1 \|\| value > MAX_ATTEMPTS/,
    "a number outside the record's bounds is refused before the write, and the row says the bound");
  assert.match(section, /local model server is exempt/,
    "the row states who is exempt and why: a budget that silently skips a conversation is a budget the reader cannot reason about");
  assert.match(limitsRoute, /if \(!isApiRequestAllowed\(req\)\)/,
    "the write is a local-only change of a machine's behaviour, like every supervisor switch");
  assert.match(limitsRoute, /isSupervisorLimits\(body\)/,
    "and the route validates the number, so the panel is not the only thing keeping the budget sane");
});

test("the Test Mode plate is its own, held until Save, above the Save row", () => {
  assert.ok(plateStart > 0, "the plate is rendered");
  assert.ok(statusStart > 0 && saveStart > 0, "the section has its status line and Save button");
  assert.ok(plateStart < statusStart && plateStart < saveStart,
    "the plate is read before the status line and the Save button it sits above");
  assert.match(section, /updateTestPending/,
    "the controls hold their edits in local state, never on a PUT of their own");
  assert.match(section, /const testDirty = test !== null && \(testPending !== null/,
    "unsaved Test Mode edits join the dirty state Save answers");
  assert.match(section, /disabled={!loaded || busy || (!dirty && !testDirty)}/,
    "Save is the button that writes them, and it wakes for Test Mode edits");
  assert.match(section, /fetch\("\/api\/supervisor\/test-mode", \{[\s\S]*?method: "PUT"/,
    "the mode writes through Save, and nowhere else");
  assert.ok(!/applyTestTimeout/.test(section), "the threshold has no Apply button of its own");
  assert.ok(!/>Apply</.test(section), "and the plate paints no Apply control");
  assert.match(section, /setTestPending\(null\);[\s\S]{0,80}setTestTimeoutDraft/,
    "Discard takes the rehearsal back, because it was never saved");
  assert.match(section, /\{testOn && \([\s\S]*?<div className="remote-access-step">/,
    "the threshold field shows only once the mode is on");
});

test("the plate says what the mode does, in numbers, and marks itself while it runs", () => {
  assert.match(section, /supervisor-test-mode-flag/, "the flag is rendered from the mode, not from a label");
  assert.match(section, /\{testOn && <span className="supervisor-test-mode-flag">Test<\/span>\}/,
    "it is painted only while the mode is on, so Off never wears a Test mark");
  assert.match(section, /every threshold is watched at \$\{String\(testSeconds\)\} seconds/,
    "the effect is stated in the app's own seconds, read from the route");
  assert.match(section, /the numbers you saved above are untouched/,
    "and the plate says the reader's patience is not being rewritten");
  assert.match(section, /setTestError\("Test Mode settings could not be read/,
    "a read that fails says so, in the plate's own status line");
  assert.match(section, /setTest\(TEST_OFF\);[\s\S]{0,120}setTestError\(/,
    "and it shows the shipped position: a plate silently displaying Off while the file said otherwise is a rehearsal the reader is not running");
  assert.match(section, /const testStatus = test === null\s*\? "Loading…"\s*: testError\s*\?\s*testError/,
    "the status line answers with the error before anything else");
});

test("the controls name the choices the coordinator acts on, and their limits", () => {
  assert.match(section, /value: "standin", label: "Stand-in judge/, "the stand-in judge is one of the three positions");
  assert.match(section, /value: "judge", label: "Real judge/, "the real judge, told it is a test, is another");
  assert.match(section, /Stop ends a stalled run, stops a silent background task and stops a child that will not/,
    "the intervention row says exactly what a stop reaches");
  assert.match(section, /PI_WEB_SUPERVISOR_MAX_ABORTS=0, PI_WEB_SUPERVISOR_MAX_WORK_STOPS=0/,
    "and the plate says the machine-wide kill switches are never lifted");
});

test("the route answers the plate, and the plate's styles are in the fork sheet", () => {
  assert.match(section, /id="supervisor-test-timeout"/, "the interval is editable in Settings");
  assert.match(route, /return NextResponse\.json\(settings\);/,
    "the route returns the saved record whole, interval included");
  assert.match(route, /if \(!isApiRequestAllowed\(req\)\)/, "the write is a local-only change of a machine's behaviour");
  for (const selector of [".supervisor-test-mode-block", ".supervisor-test-mode-flag", ".supervisor-test-mode-select"]) {
    assert.ok(css.includes(selector), `${selector} is styled in app/native-theme.css, not inline`);
  }
});
