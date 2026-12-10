import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const routeSource = readFileSync(new URL("./running/events/route.ts", import.meta.url), "utf8");
const rpcManagerSource = readFileSync(new URL("../../../lib/rpc-manager.ts", import.meta.url), "utf8");
const runtimeClientSource = readFileSync(new URL("../../../lib/runtime-client.ts", import.meta.url), "utf8");
const topicsSource = readFileSync(new URL("../../../lib/app-events/topics.ts", import.meta.url), "utf8");
const sidebarSource = readFileSync(new URL("../../../components/SessionSidebar.tsx", import.meta.url), "utf8");

test("running SSE frames carry the session-list version for cross-window refresh", () => {
  assert.match(routeSource, /import \{ getSessionListVersion \} from "@\/lib\/session-reader"/);
  const frames = routeSource.match(/encode\(\{ type: "running"[\s\S]*?\}\)/g) ?? [];
  assert.ok(frames.length >= 2, "expected initial + subscriber frames");
  for (const frame of frames) {
    assert.match(frame, /sessionListVersion: getSessionListVersion\(\)/, frame);
  }
});

test("a session the runtime creates reaches an open sidebar without a page reload", () => {
  // The runtime owns the sessions, so a session it creates - the supervisor's evaluator, a
  // subagent child, a conversation started in another window - is in no disk scan this process
  // reads and bumps no session-list version. Every version check the sidebar has is about files,
  // so the row showed up only after the reader reloaded the page (the report: the evaluator
  // session opened, and the sidebar listed it only on a manual refresh).
  assert.match(
    runtimeClientSource,
    /payload\?\.kind === "registered"[\s\S]{0,500}?noteLiveSessions\(\[frame\.sessionId\]\)/,
    "the runtime's registration frame must be the moment the web process notices the session",
  );
  assert.match(runtimeClientSource, /current\.liveSessionEpoch \+= 1;/, "an unseen live id bumps the epoch");
  assert.match(runtimeClientSource, /export function subscribeLiveSessionChange/, "the epoch has a publisher");
  assert.match(runtimeClientSource, /export function getLiveSessionEpoch/, "the epoch is readable by the streams");
  assert.doesNotMatch(runtimeClientSource, /sessionListVersion: number;/, "the dead field is not kept beside the epoch");

  // Both the shared app-events stream and the single-topic route carry it, so a phone shell
  // reading one stream and the desktop reading the bus hear the same news.
  assert.match(topicsSource, /subscribeLiveSessionChange\(\(\) => \{[\s\S]{0,200}?type: "live-sessions"/);
  assert.match(routeSource, /import \{[^}]*\bsubscribeLiveSessionChange\b[^}]*\} from "@\/lib\/runtime-client"/);
  assert.match(
    routeSource,
    /encode\(\{ type: "live-sessions", liveSessionEpoch: getLiveSessionEpoch\(\), sessionUiStateRevision: getSessionUiStateRevision\(\) \}\)/,
    "every frame on this stream keeps the sidebar's own revision, so a frame never clears it",
  );
  assert.match(routeSource, /liveSessionEpoch: getLiveSessionEpoch\(\)/, "the snapshot frame carries the epoch too");

  // The sidebar reloads on a change, and treats the frame it is handed at subscribe as a snapshot.
  assert.match(sidebarSource, /liveSessionEpoch\?: number/, "the running frame type carries the epoch");
  assert.match(sidebarSource, /liveSessionEpochRef\.current === null/, "the first frame is a snapshot, not an invalidation");
  assert.match(sidebarSource, /liveSessionsChanged/, "an epoch change reloads the list");

  // A running id with no row is chased with bounded, forced attempts: /api/sessions merges the
  // runtime's live sessions from a 1.5 s cache, so one attempt can answer without the row.
  assert.match(sidebarSource, /RUNNING_REFETCH_MAX_ATTEMPTS/);
  assert.match(sidebarSource, /\(id\) => !known\.has\(id\) && \(attempts\.get\(id\) \?\? 0\) < RUNNING_REFETCH_MAX_ATTEMPTS/);
});

test("running-state broadcasts fire on both agent_start and agent_end", () => {
  const start = rpcManagerSource.indexOf('if (event.type === "agent_start")');
  const end = rpcManagerSource.indexOf('if (event.type === "agent_end")');
  assert.ok(start !== -1 && end !== -1);
  const startBlock = rpcManagerSource.slice(start, end);
  assert.match(startBlock, /notifyRunningChange\(\)/);
  assert.match(rpcManagerSource.slice(end, end + 400), /notifyRunningChange\(\)/);
});

test("session_info_changed invalidates the list cache and broadcasts a version frame", () => {
  const idx = rpcManagerSource.indexOf('if (event.type === "session_info_changed")');
  assert.ok(idx !== -1);
  const block = rpcManagerSource.slice(idx, idx + 400);
  assert.match(block, /invalidateSessionListCache\(\)/);
  assert.match(block, /notifyRunningChange\(\)/);
});

test("isRunning consults the SDK's isIdle so retry backoff is not mistaken for idle", () => {
  const idx = rpcManagerSource.indexOf("isRunning(): boolean");
  const block = rpcManagerSource.slice(idx, rpcManagerSource.indexOf("evictIfDiskAhead"));
  assert.match(block, /this\.inner\.isIdle/);
  assert.match(block, /sdkIdle === false/);
});

test("idle-timer resets cover retry backoff events", () => {
  const set = rpcManagerSource.slice(
    rpcManagerSource.indexOf("const IDLE_RESET_EVENT_TYPES"),
    rpcManagerSource.indexOf("]);", rpcManagerSource.indexOf("const IDLE_RESET_EVENT_TYPES")),
  );
  for (const type of ["auto_retry_start", "summarization_retry_scheduled", "summarization_retry_attempt_start"]) {
    assert.match(set, new RegExp(`"${type}"`));
  }
  assert.doesNotMatch(set, /"auto_compaction_end"/);
});
