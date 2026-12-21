import assert from "node:assert/strict";
import test from "node:test";
import {
  assessBackgroundTaskCompaction,
  classifyBackgroundTaskDuration,
  LONG_TASK_MIN_RUNTIME_MS,
  UNKNOWN_TASK_MIN_RUNTIME_MS,
} from "./background-task-compaction.ts";

test("classifies common build and test commands as long-running work", () => {
  for (const command of [
    "pnpm build",
    "npm run test",
    "xcodebuild -scheme App",
    "cargo test",
    "swift build",
    "pytest -q",
    "npx playwright test",
    "cd app && pnpm run build",
  ]) {
    assert.equal(classifyBackgroundTaskDuration({ command, name: null }), "long", command);
  }
});

test("recognizes short inspection commands without promoting them by age", () => {
  assert.equal(classifyBackgroundTaskDuration({ command: "git status --short", name: null }), "short");
  const result = assessBackgroundTaskCompaction(
    [{ id: "git", command: "git status", name: null, startTime: 0, bytesWritten: 0 }],
    60_000,
    95,
  );
  assert.deepEqual(result, { shouldCompact: false, recheckAfterMs: null, qualifyingTaskIds: [] });
});

test("waits for the runtime threshold of a known long command", () => {
  const now = 50_000;
  const task = { id: "build", command: "pnpm build", name: null, startTime: now - 2_000, bytesWritten: 0 };
  assert.deepEqual(assessBackgroundTaskCompaction([task], now, 90), {
    shouldCompact: false,
    recheckAfterMs: LONG_TASK_MIN_RUNTIME_MS - 2_000,
    qualifyingTaskIds: [],
  });
  assert.deepEqual(assessBackgroundTaskCompaction([task], now + LONG_TASK_MIN_RUNTIME_MS, 90), {
    shouldCompact: true,
    recheckAfterMs: null,
    qualifyingTaskIds: ["build"],
  });
});

test("unknown commands need a longer observed runtime", () => {
  const now = 50_000;
  const task = { id: "unknown", command: "custom-runner --do-work", name: null, startTime: now, bytesWritten: 100 };
  assert.deepEqual(assessBackgroundTaskCompaction([task], now, 90).recheckAfterMs, UNKNOWN_TASK_MIN_RUNTIME_MS);
  assert.equal(assessBackgroundTaskCompaction([task], now + UNKNOWN_TASK_MIN_RUNTIME_MS, 90).shouldCompact, true);
});

test("context below the threshold never schedules background compaction", () => {
  const task = { id: "build", command: "pnpm build", name: null, startTime: 0, bytesWritten: 0 };
  assert.deepEqual(assessBackgroundTaskCompaction([task], 60_000, 79), {
    shouldCompact: false,
    recheckAfterMs: null,
    qualifyingTaskIds: [],
  });
});

test("output silence does not disqualify a long build", () => {
  const task = { id: "build", command: "pnpm build", name: null, startTime: 0, bytesWritten: 0 };
  assert.equal(assessBackgroundTaskCompaction([task], LONG_TASK_MIN_RUNTIME_MS, 85).shouldCompact, true);
});
