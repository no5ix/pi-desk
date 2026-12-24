import assert from "node:assert/strict";
import { createJiti } from "jiti";
import test from "node:test";
const jiti = createJiti(import.meta.url);
const { NEW_SESSION_SUPERVISOR_DEFAULT, readNewSessionSupervisor, writeNewSessionSupervisor, clearNewSessionSupervisorChoice } = await jiti.import("./new-session-supervisor.ts");
test("a new session is always supervised by default, and the choice is in memory only", () => {
  clearNewSessionSupervisorChoice();
  assert.equal(NEW_SESSION_SUPERVISOR_DEFAULT, true);
  assert.equal(readNewSessionSupervisor(), true, "no flip means on");
  writeNewSessionSupervisor(false);
  assert.equal(readNewSessionSupervisor(), false, "a switch-off carries into the session started from this page");
  writeNewSessionSupervisor(true);
  assert.equal(readNewSessionSupervisor(), true);
  clearNewSessionSupervisorChoice();
  assert.equal(readNewSessionSupervisor(), true, "forgetting the choice returns the next page to on");
});
