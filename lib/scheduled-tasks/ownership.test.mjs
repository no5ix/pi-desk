import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  readSchedulerOwnerMode,
  schedulerDisabled,
  runtimeShouldSchedule,
  webSchedulerRule,
  isUnknownMethodError,
} = await createJiti(import.meta.url).import("./ownership.ts");

/**
 * The one rule both processes read. It is pure and it is tested as a table, because every row here
 * is a way the schedule can end up with zero owners (a task that never fires) or two (a task that
 * fires twice). The lease makes the second safe; this rule is what makes it not happen.
 */

test("the switch defaults to auto and ignores junk", () => {
  assert.equal(readSchedulerOwnerMode({}), "auto");
  assert.equal(readSchedulerOwnerMode({ PI_SCHEDULER_OWNER: "WEB" }), "web");
  assert.equal(readSchedulerOwnerMode({ PI_SCHEDULER_OWNER: "runtime" }), "runtime");
  assert.equal(readSchedulerOwnerMode({ PI_SCHEDULER_OWNER: "sideways" }), "auto");
});

test("the runtime ticks in auto and runtime mode, never in web mode", () => {
  assert.equal(runtimeShouldSchedule({}), true);
  assert.equal(runtimeShouldSchedule({ PI_SCHEDULER_OWNER: "runtime" }), true);
  assert.equal(runtimeShouldSchedule({ PI_SCHEDULER_OWNER: "web" }), false);
  assert.equal(runtimeShouldSchedule({ PI_WEB_DISABLE_SCHEDULER: "1" }), false);
  assert.equal(schedulerDisabled({ PI_WEB_DISABLE_SCHEDULER: "1" }), true);
});

test("a runtime that can own the schedule leaves the web process idle", () => {
  assert.deepEqual(
    webSchedulerRule({ mode: "auto", disabled: false, runtimeConnected: true, runtimeSupportsScheduler: true }),
    { run: false, reason: "runtime-supported" },
  );
});

test("no runtime means the web process is the clock, and says why", () => {
  assert.deepEqual(
    webSchedulerRule({ mode: "auto", disabled: false, runtimeConnected: false, runtimeSupportsScheduler: null }),
    { run: true, reason: "runtime-absent" },
  );
  // Connected, never answered: not proven able. A schedule with no owner is the worse failure.
  assert.equal(webSchedulerRule({ mode: "auto", disabled: false, runtimeConnected: true, runtimeSupportsScheduler: null }).run, true);
});

test("an older runtime with no scheduler methods is named, not guessed at", () => {
  assert.deepEqual(
    webSchedulerRule({ mode: "auto", disabled: false, runtimeConnected: true, runtimeSupportsScheduler: false }),
    { run: true, reason: "runtime-unsupported" },
  );
});

test("the explicit modes win over the facts", () => {
  assert.deepEqual(
    webSchedulerRule({ mode: "web", disabled: false, runtimeConnected: true, runtimeSupportsScheduler: true }),
    { run: true, reason: "owner-mode-web" },
  );
  assert.deepEqual(
    webSchedulerRule({ mode: "runtime", disabled: false, runtimeConnected: false, runtimeSupportsScheduler: null }),
    { run: false, reason: "runtime-supported" },
  );
});

test("the disabled switch stops both owners, and is its own reason", () => {
  assert.deepEqual(
    webSchedulerRule({ mode: "web", disabled: true, runtimeConnected: false, runtimeSupportsScheduler: null }),
    { run: false, reason: "disabled" },
  );
});

test("an older runtime is recognised by its refusal, not by a version string", () => {
  assert.equal(isUnknownMethodError({ code: "unknown_method", message: "no such method" }), true);
  assert.equal(isUnknownMethodError({ message: "unknown method scheduledTasks.status" }), true);
  assert.equal(isUnknownMethodError({ code: "timeout", message: "the call was late" }), false);
  assert.equal(isUnknownMethodError(null), false);
});
