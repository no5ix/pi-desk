import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { runStallFromNotice, runStallFromLiveness, stalledForMs, isSameRunStall } =
  await jiti.import("./chat-run-stall.ts");

// A five-minute notice, the report's shape: "no progress for 5min 9s".
const NOTICE_MS = 309_000;

test("a notice is mirrored with the instant its silence began", () => {
  const stall = runStallFromNotice(
    { type: "agent_stalled", phase: "waiting_model", noProgressMs: NOTICE_MS, at: 9_000_000_000, reason: "stalled" },
    500_000,
  );
  assert.equal(stall.phase, "waiting_model");
  assert.equal(stall.noProgressMs, NOTICE_MS);
  // The frame's `at` is the server's clock; the start is placed on this device's clock by
  // subtracting the length, so two clocks never meet inside one number.
  assert.equal(stall.sinceAt, 500_000 - NOTICE_MS);
  assert.equal(stall.at, 500_000);
  assert.equal(stall.unboundedCommand, false);
});

test("the unbounded-command frame is the one the label must not soften", () => {
  const byReason = runStallFromNotice({ phase: "bash", noProgressMs: 60_000, reason: "unbounded_command" }, 1_000);
  const byFlag = runStallFromNotice({ phase: "bash", noProgressMs: 60_000, unboundedCommand: true }, 1_000);
  const plain = runStallFromNotice({ phase: "bash", noProgressMs: 60_000, reason: "stalled" }, 1_000);
  assert.equal(byReason.unboundedCommand, true);
  assert.equal(byFlag.unboundedCommand, true);
  assert.equal(plain.unboundedCommand, false);
});

test("a phase this build does not know is not allowed to name the model", () => {
  assert.equal(runStallFromNotice({ phase: "quantum_flux", noProgressMs: 60_000 }, 1_000).phase, "unknown");
  assert.equal(runStallFromNotice({ noProgressMs: 60_000 }, 1_000).phase, "unknown");
  assert.equal(runStallFromNotice({ phase: "mcp_wait", noProgressMs: 60_000 }, 1_000).phase, "mcp_wait");
});

test("a state read mirrors the silence that is happening, not the one that was announced", () => {
  // The server noticed at 60s and the run has said nothing for ten minutes since: the honest
  // sentence is the ten minutes. The announced number is the floor, never the ceiling.
  const stall = runStallFromLiveness(
    { phase: "waiting_model", lastProgressAt: 400_000, noProgressMs: 600_000, stalledMs: 60_000, noticeMs: 60_000, abortMs: 0 },
    1_000_000,
  );
  assert.equal(stall.noProgressMs, 600_000);
  assert.equal(stall.sinceAt, 400_000);
  assert.equal(stall.phase, "waiting_model");
});

test("a state read that reports no silence in force is no stall at all", () => {
  const idle = { phase: "idle", lastProgressAt: null, noProgressMs: 0, stalledMs: 0, noticeMs: 60_000, abortMs: 0 };
  const moved = { phase: "waiting_model", lastProgressAt: 990_000, noProgressMs: 1_000, stalledMs: 0, noticeMs: 60_000, abortMs: 0 };
  assert.equal(runStallFromLiveness(idle, 1_000_000), null);
  assert.equal(runStallFromLiveness(moved, 1_000_000), null,
    "the run moved: the notice is history, and the line says nothing about it");
  assert.equal(runStallFromLiveness(undefined, 1_000_000), null);
  assert.equal(runStallFromLiveness(null, 1_000_000), null);
});

test("the label's number grows with the silence and never walks backwards", () => {
  const stall = runStallFromNotice({ phase: "waiting_model", noProgressMs: NOTICE_MS }, 1_000_000);
  // `elapsedMs` is the hook's own measurement of the silence — the time from `sinceAt` to
  // now — so the announced length is the floor of it, never an offset added to it.
  assert.equal(stalledForMs(stall, null), NOTICE_MS, "the ticking hook has not measured yet (the server render)");
  assert.equal(stalledForMs(stall, 0), NOTICE_MS);
  assert.equal(stalledForMs(stall, 1_000), NOTICE_MS, "a measured silence shorter than the announced one is still the announced one");
  assert.equal(stalledForMs(stall, NOTICE_MS + 60_000), NOTICE_MS + 60_000,
    "the silence keeps growing, and the number says so");
  assert.equal(stalledForMs(stall, -5_000), NOTICE_MS, "a device clock that moved back costs no sentence");
});

test("the same silence costs no re-render, and a new silence does", () => {
  const now = 2_000_000;
  const a = runStallFromNotice({ phase: "waiting_model", noProgressMs: NOTICE_MS }, now);
  const same = runStallFromNotice({ phase: "waiting_model", noProgressMs: NOTICE_MS }, now + 5_000);
  const longer = runStallFromLiveness(
    { phase: "waiting_model", lastProgressAt: 0, noProgressMs: NOTICE_MS + 30_000, stalledMs: NOTICE_MS, noticeMs: 60_000, abortMs: 0 },
    now,
  );
  const moved = runStallFromNotice({ phase: "tool", noProgressMs: NOTICE_MS }, now);
  assert.equal(isSameRunStall(a, a), true);
  assert.equal(isSameRunStall(a, same), false, "a mirror taken later is a mirror about a longer silence");
  assert.equal(isSameRunStall(a, longer), false);
  assert.equal(isSameRunStall(a, moved), false);
  assert.equal(isSameRunStall(null, null), true, "the clear case is idempotent: a stream of events costs no render");
  assert.equal(isSameRunStall(a, null), false);
  assert.equal(isSameRunStall(null, a), false);
});
