import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  IDLE_RETENTION_REASONS,
  IDLE_SESSION_CAP_GRACE_MS,
  IDLE_SESSION_CAP_MAX_BYTES,
  resolveIdleSessionCapBytes,
  resolveIdleSessionCapGraceMs,
  selectIdleSessionsToEvict,
  selectIdleSessionsUnderPressure,
} = await jiti.import("./idle-session-cap.ts");
const {
  AgentSessionWrapper,
  enforceIdleSessionCap,
  getSessionRetentionRecords,
  reapDestroyedRpcSessions,
} = await jiti.import("./rpc-manager.ts");
const { registerSessionLivenessProvider } = await jiti.import("./session-liveness.ts");
const { recordBackgroundTasksRunning, clearBackgroundTasksRunning } = await jiti.import("./background-tasks/running-index.ts");

const MB = 1024 * 1024;
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("any number of small sessions stays warm: only bytes are capped", () => {
  // 0.8.1 capped the count at 4, so switching among a handful of few-MB sessions cold-started each one on return.
  const candidates = Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, idleSince: i, bytes: 1 * MB }));
  assert.deepEqual(selectIdleSessionsToEvict(candidates), []);
});

test("the byte budget is the 64 MB the heap ceiling was sized around", () => {
  // The read-only view cache makes a released session a map hit, so the budget
  // is a heap decision: 64 MB of session files is ~80 MB of the 1.5 GB ceiling.
  assert.equal(IDLE_SESSION_CAP_MAX_BYTES, 64 * MB);
  assert.equal(IDLE_SESSION_CAP_GRACE_MS, 15_000);
});

test("PI_WEB_IDLE_CAP_BYTES is read in MB, clamped, and 0 uncaps", () => {
  assert.equal(resolveIdleSessionCapBytes("256"), 256 * MB);
  assert.equal(resolveIdleSessionCapBytes("0"), Number.MAX_SAFE_INTEGER);
  assert.equal(resolveIdleSessionCapBytes("1"), 4 * MB);
  assert.equal(resolveIdleSessionCapBytes("999999"), 4096 * MB);
  for (const bad of ["-5", "abc", "NaN"]) {
    assert.equal(resolveIdleSessionCapBytes(bad), IDLE_SESSION_CAP_MAX_BYTES, `PI_WEB_IDLE_CAP_BYTES=${bad}`);
  }
});

test("PI_WEB_IDLE_CAP_GRACE_MS accepts a plain millisecond count", () => {
  assert.equal(resolveIdleSessionCapGraceMs("0"), 0);
  assert.equal(resolveIdleSessionCapGraceMs("45000"), 45_000);
  assert.equal(resolveIdleSessionCapGraceMs("soon"), IDLE_SESSION_CAP_GRACE_MS);
});

test("evicts older sessions that would break the byte budget, newest first wins", () => {
  const evict = selectIdleSessionsToEvict([
    { id: "old-big", idleSince: 1, bytes: 135 * MB },
    { id: "small", idleSince: 2, bytes: 1 * MB },
    { id: "new-big", idleSince: 3, bytes: 135 * MB },
  ], { maxBytes: 200 * MB });
  assert.deepEqual(evict, ["old-big"]);
});

test("the newest session is kept even when it alone is over budget", () => {
  assert.deepEqual(selectIdleSessionsToEvict([
    { id: "huge", idleSince: 2, bytes: IDLE_SESSION_CAP_MAX_BYTES * 2 },
    { id: "older", idleSince: 1, bytes: 1 },
  ]), ["older"]);
});

test("nothing to evict under both limits", () => {
  assert.deepEqual(selectIdleSessionsToEvict([]), []);
  assert.deepEqual(selectIdleSessionsToEvict([{ id: "a", idleSince: 1, bytes: 10 }]), []);
});

function makeInner(sessionId, sessionFile) {
  return {
    sessionId,
    sessionFile,
    isBashRunning: false,
    isStreaming: false,
    isCompacting: false,
    isIdle: true,
    extensionRunner: {},
    agent: { state: {} },
    sessionManager: { getCwd: () => tmpdir(), getEntry: () => undefined },
    subscribe: () => () => {},
    dispose() { this.disposed = true; },
  };
}

function withRegistry(t, count, bytesEach = 10) {
  const dir = mkdtempSync(join(tmpdir(), "idle-cap-"));
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map();
  const wrappers = [];
  for (let i = 0; i < count; i += 1) {
    const file = join(dir, `s${i}.jsonl`);
    writeFileSync(file, "x".repeat(bytesEach));
    const wrapper = new AgentSessionWrapper(makeInner(`s${i}`, file));
    globalThis.__piSessions.set(`s${i}`, wrapper);
    wrappers.push(wrapper);
  }
  t.after(() => {
    for (const wrapper of wrappers) wrapper.destroy();
    globalThis.__piSessions = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, wrappers };
}

const later = () => Date.now() + IDLE_SESSION_CAP_GRACE_MS + 1;

test("enforceIdleSessionCap shuts down the oldest unwatched idle sessions beyond the cap", async (t) => {
  const { wrappers } = withRegistry(t, 5);
  // Five 10-byte files against a 40-byte budget: the oldest one goes.
  const evicted = enforceIdleSessionCap(later(), { maxBytes: 40 });
  await nextTurn();
  assert.equal(evicted.length, 1);
  assert.equal(wrappers.filter((w) => !w.isAlive()).length, 1);
  assert.equal(wrappers.filter((w) => w.isAlive()).length, 4);
});

test("running, watched, liveness-held and fileless sessions are never capped", async (t) => {
  const { wrappers } = withRegistry(t, 8);
  const [running, watched, held, fileless] = wrappers;
  running.inner.isIdle = false; // mid auto-retry: isRunning() must hold it
  const unsubscribe = watched.onEvent(() => {});
  t.after(unsubscribe);
  const release = registerSessionLivenessProvider({ name: "test", sessionId: held.sessionId, isActive: () => true });
  t.after(release);
  fileless.inner.sessionFile = "";

  for (const wrapper of [running, watched, held, fileless]) assert.equal(wrapper.idleCapCandidate(later()), null);
  // The four other 10-byte sessions fit the 40-byte budget exactly.
  enforceIdleSessionCap(later(), { maxBytes: 40 });
  await nextTurn();
  for (const wrapper of [running, watched, held, fileless]) assert.equal(wrapper.isAlive(), true);
  assert.equal(wrappers.every((w) => w.isAlive()), true);
});

test("a session within the grace period after losing its listener is not a candidate", (t) => {
  const { wrappers } = withRegistry(t, 1);
  const unsubscribe = wrappers[0].onEvent(() => {});
  unsubscribe();
  assert.equal(wrappers[0].idleCapCandidate(Date.now()), null);
  assert.notEqual(wrappers[0].idleCapCandidate(later()), null);
});

test("losing the last listener notifies the registry once", (t) => {
  const { wrappers } = withRegistry(t, 1);
  let calls = 0;
  wrappers[0].onUnwatched(() => { calls += 1; });
  const a = wrappers[0].onEvent(() => {});
  const b = wrappers[0].onEvent(() => {});
  a();
  assert.equal(calls, 0);
  b();
  b();
  assert.equal(calls, 1);
});

// ---------------------------------------------------------------------------
// The pressure policy, the reason codes, and the registry reaper
//
// These are the parts of the idle valve that only exist to be read: the heap-pressure selection,
// the reason a session is kept, and the sweep that removes a wrapper the destroy hooks failed to
// remove. All three answer questions a person diagnosing a long-lived runtime asks in words, so
// they are pinned in the same shape they are reported in.
// ---------------------------------------------------------------------------

test("the pressure policy takes the oldest idle sessions, stops at the target, sheds a bounded number", () => {
  const candidates = [
    { id: "oldest", idleSince: 1, bytes: 40 * MB },
    { id: "middle", idleSince: 2, bytes: 30 * MB },
    { id: "newest", idleSince: 3, bytes: 20 * MB },
  ];
  // Target 50 MB: the oldest goes, and the sweep stops the moment the kept bytes fit.
  assert.deepEqual(selectIdleSessionsUnderPressure(candidates, { targetBytes: 50 * MB }), ["oldest"]);
  // Omitting a byte target selects by count only: heapUsed is never compared to file sizes.
  assert.deepEqual(selectIdleSessionsUnderPressure(candidates, { maxEvictions: 2 }), ["oldest", "middle"]);
  // Target zero remains the explicit legacy byte-budget form.
  assert.deepEqual(selectIdleSessionsUnderPressure(candidates, { targetBytes: 0 }), ["oldest", "middle", "newest"]);
  // The per-sweep bound: a badly set target sheds a few sessions at a time, never the process.
  assert.deepEqual(selectIdleSessionsUnderPressure(candidates, { targetBytes: 0, maxEvictions: 1 }), ["oldest"]);
  // Already under the recovery mark: the hysteresis' own clause, and nothing is destroyed.
  assert.deepEqual(selectIdleSessionsUnderPressure(candidates, { targetBytes: 90 * MB }), []);
  assert.deepEqual(selectIdleSessionsUnderPressure([], { targetBytes: 0 }), []);
});

test("the retention reasons are the valve's clauses, reported per session", (t) => {
  const { wrappers } = withRegistry(t, 6);
  const [running, watched, held, fileless, deleted, plain] = wrappers;
  running.inner.isIdle = false;
  const unsubscribe = watched.onEvent(() => {});
  t.after(unsubscribe);
  const releaseProvider = registerSessionLivenessProvider({ name: "reasons", sessionId: held.sessionId, isActive: () => true });
  t.after(releaseProvider);
  fileless.inner.sessionFile = "";
  const goneFile = deleted.inner.sessionFile;
  rmSync(goneFile, { force: true });

  const info = (wrapper) => wrapper.idleRetentionInfo(later());
  assert.equal(info(running).reason, "running");
  assert.equal(info(running).candidate, null);
  assert.equal(info(watched).reason, "browser_listener");
  assert.equal(info(held).reason, "active_liveness_provider");
  assert.equal(info(fileless).reason, "no_session_file");
  assert.equal(info(deleted).reason, "session_file_gone", "a deleted transcript is a candidate at zero bytes, and says why");
  assert.equal(info(deleted).candidate?.bytes, 0);
  assert.equal(info(plain).reason, "eligible");
  assert.notEqual(info(plain).candidate, null);

  // A background task the extension reports as running keeps the wrapper loaded (2026-02, by
  // request: "its full suite test background task was always killed automatically"). Destroying
  // the wrapper fires `session_shutdown(quit)` and pi-background-tasks SIGTERMs every task it
  // runs, so a wrapper whose task is mid-run is not idle — and the worker's "end the turn and
  // wait for the wake" promise survives a tab switch.
  recordBackgroundTasksRunning(plain.sessionId, { running: 1, unseenFailed: 0, observedAt: later(), cwd: "/repo" });
  t.after(() => clearBackgroundTasksRunning(plain.sessionId));
  assert.equal(info(plain).reason, "background_tasks");
  assert.equal(info(plain).candidate, null, "a running task is a refusal, not a byte figure");
  clearBackgroundTasksRunning(plain.sessionId);
  assert.equal(info(plain).reason, "eligible", "the mark clearing releases the refusal: finished work never keeps a session loaded");

  // Inside the grace window, the reason is the grace, not a refusal without a name.
  const fresh = wrappers[5];
  assert.equal(fresh.idleRetentionInfo(Date.now()).reason, "grace");

  // The report's rows use exactly these codes, so a count in the report cannot drift from the rule.
  const rows = getSessionRetentionRecords(later());
  assert.ok(rows.length >= 6, `the report covers the registry: ${String(rows.length)}`);
  for (const row of rows) {
    assert.ok(IDLE_RETENTION_REASONS.includes(row.retentionReason), `unknown reason ${String(row.retentionReason)}`);
    assert.equal(typeof row.bytes, "number");
    assert.equal(row.entries, null, "the report never walks a transcript to count entries");
    assert.ok(!("messages" in row) && !("prompt" in row) && !("content" in row), "a row carries no conversation content");
  }

  // The codes are the valve's, in the valve's order: every clause of the predicate has a name, and
  // the protocol module re-exports this union as wire vocabulary.
  assert.deepEqual([...IDLE_RETENTION_REASONS].sort(), [
    "active_custom_ui",
    "active_liveness_provider",
    "background_tasks",
    "browser_listener",
    "eligible",
    "forced_shutdown",
    "grace",
    "no_session_file",
    "not_alive",
    "pending_extension_request",
    "queued_composer",
    "running",
    "session_file_gone",
  ].sort());
});

test("destroy hooks are a list, and a disposed wrapper leaves the registry", async (t) => {
  const { wrappers } = withRegistry(t, 2);
  const [first, second] = wrappers;

  // The leak that made a runtime 4 GB over 32 hours: destroy hooks were a **single slot**. The
  // registry's removal hook was registered when the wrapper was created, the runtime host's
  // event-feed release was registered when the wrapper was watched, and the second replaced the
  // first. Every destroyed session stayed in `__piSessions` - dead, unreferenced by any page,
  // holding its parsed transcript, its extensions, its widget lines - for the life of the process.
  // A wrapper the host is also watching has two destroy hooks: the registry's removal, added when
  // the wrapper entered the registry, and the host's event-feed release, added when it was watched.
  // The host's has to be additive, and this is the shape that proves a later hook does not replace
  // an earlier one.
  let firstFired = 0;
  let secondFired = 0;
  first.onDestroy(() => { firstFired += 1; });
  first.onDestroy(() => { secondFired += 1; });
  first.destroy();
  await nextTurn();
  await nextTurn();

  assert.equal(firstFired, 1, "the first hook fires");
  assert.equal(secondFired, 1, "the second fires as well: hooks are a list, not a slot");
  assert.equal(first.isAlive(), false);
  assert.ok(typeof first.disposeSettledAt === "number", "a disposed wrapper says so, and the reaper can see it");
  // One hook throwing takes nothing down with it: the registry's removal is not the hook that
  // throws, and a destroy that stops halfway is a wrapper that keeps its session open.
  second.destroy();
  await nextTurn();
  assert.equal(second.isAlive(), false);

  // The second line. A corpse in the registry - a wrapper that finished disposing and whose entry
  // outlived it, for whatever reason - is removed by a sweep that needs no hook to have fired.
  globalThis.__piSessions.set("corpse", first);
  // A closing wrapper is not a corpse: its extensions may still be appending to the session file,
  // and a replacement that opens the file mid-append branches away from that tail.
  globalThis.__piSessions.set("closing", { sessionId: "closing", isAlive: () => false, disposeSettledAt: null });
  // A live wrapper is never reaped.
  globalThis.__piSessions.set("live", { sessionId: "live", isAlive: () => true, disposeSettledAt: null });

  // Both harness wrappers were destroyed above, and this test's registry was built by hand - so
  // neither has a registry removal hook, which is exactly the situation the reaper exists for. It
  // recognises a corpse by the wrapper, not by a hook.
  const reaped = reapDestroyedRpcSessions();
  assert.deepEqual(reaped, ["s0", "s1", "corpse"], "every disposed wrapper in the registry is reaped");
  assert.equal(globalThis.__piSessions.has("corpse"), false);
  assert.equal(globalThis.__piSessions.has("closing"), true, "a closing wrapper is left to finish");
  assert.equal(globalThis.__piSessions.has("live"), true, "a live wrapper is never reaped");

  // Reaping is idempotent: a sweep over a clean registry answers with nothing and changes nothing.
  assert.deepEqual(reapDestroyedRpcSessions(), []);
  globalThis.__piSessions.delete("closing");
  globalThis.__piSessions.delete("live");
});
