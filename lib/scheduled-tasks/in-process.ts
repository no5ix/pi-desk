/**
 * The scheduled-task runner's seam **inside the Pi SDK runtime process**.
 *
 * `runtime.ts` is the same seam as seen from the web process: it asked the runtime over the
 * socket to open a session, and the run's own bookkeeping (the schedule, the lease, the run
 * index) lived next to it. That pairing is what made a scheduled task die with the web server:
 * the clock was in the disposable process and the session was in the durable one.
 *
 * This file moves the clock next to the sessions. The runtime owns the session registry
 * (`lib/rpc-manager.ts`), it outlives a `next dev` restart, a Ctrl-C and an `npm ci`, so the
 * scheduler ticks here and calls the registry directly - the same call `runtime/host.ts`
 * answers for `session.start`, with no socket hop and no second registry.
 *
 * The one thing the web process used to do that this process cannot: warm the **web's** session
 * list cache. The service publishes a `sessions_changed` frame for every run that opens a
 * session, and the web's client invalidates on it, so a session a task created at 03:00 is in
 * the sidebar the next time the page reads the list.
 */
import { existsSync } from "node:fs";
import { branchTargetedSession } from "./runner";
import type { RunnerDeps, RunnerSession } from "./runner";
import type { ScheduledTask } from "./types";

/**
 * Open a brand-new run session for a Scheduled page task.
 *
 * The key is one-time (`__scheduled__<uuid>`), exactly as the web-side seam made it: concurrent
 * starts sharing a key would be merged into one session by the registry's start lock.
 */
async function startRunSession(
  cwd: string,
  options: {
    toolNames: string[];
    initialModel?: { provider: string; modelId: string };
    thinkingLevel?: string;
    allowInitialModelFallback: boolean;
  },
): Promise<{ session: RunnerSession; sessionId: string }> {
  const [{ startRpcSession }, { allowFileRoot }] = await Promise.all([
    import("../rpc-manager"),
    import("../file-access"),
  ]);
  const { session, realSessionId } = await startRpcSession(`__scheduled__${crypto.randomUUID()}`, "", cwd, {
    toolNames: options.toolNames,
    ...(options.initialModel ? { initialModel: options.initialModel } : {}),
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel as never } : {}),
    allowInitialModelFallback: options.allowInitialModelFallback,
  });
  allowFileRoot(cwd);
  return { session: session as unknown as RunnerSession, sessionId: realSessionId };
}

/**
 * Open the conversation a Send Later prompt belongs to.
 *
 * The rules are the web-side seam's, unchanged: the conversation is opened by id plus its file,
 * its tools, name and history are left as they are, and a conversation that has been deleted is
 * an ordinary failed run. `startRpcSession` here is the **registry's**, so the wrapper the run
 * prompts is the wrapper the page's stream is attached to - one registry, one truth.
 */
async function startTargetRunSession(task: ScheduledTask): Promise<{ session: RunnerSession; sessionId: string; targetConfirmed: boolean }> {
  if (!task.targetSessionId) throw new Error("A targeted run needs a target session id");
  const [rpcManager, sessionReader, { allowFileRoot }] = await Promise.all([
    import("../rpc-manager"),
    import("../session-reader"),
    import("../file-access"),
  ]);
  const { startRpcSession, persistRpcSessionFile } = rpcManager;
  const { resolveSessionPath } = sessionReader;
  // The file first, the registry second. Pi delays a session's first JSONL flush until a message
  // exists, so a conversation the reader opened and armed with Send Later (a fresh chat, zero
  // messages) has **no file at all** while its wrapper is alive in this process. Reading that as
  // "deleted" is what made the run answer `no longer exists` and the row sit still: the prompt
  // cannot be delivered to a conversation the run cannot open, and the writer of that file is the
  // wrapper that holds the conversation. A conversation with no wrapper and no file is the
  // deleted case the sentence below is for, and it stays a plain failed run.
  //
  // A path-cache entry must be checked against the disk before it is opened. A fresh chat caches
  // its assigned path at registration; if its wrapper idles out before pi's first flush, the entry
  // outlives a file that **never existed**, and pi's open() mints a brand-new session (new id, new
  // timestamp) at that absent path. The run then answers in an anonymous conversation wearing the
  // old filename: the run's id matches neither the target nor the filename, and the sidebar hides
  // the session as if a Scheduled task had produced it — the Send Later chat vanishes from the
  // project tree while its subagents surface as orphan rows. A cached path that is not on disk is
  // no file: the wrapper registry is the only writer that can create it.
  let sessionFile = await resolveSessionPath(task.targetSessionId);
  if (sessionFile && !existsSync(sessionFile)) sessionFile = null;
  sessionFile ??= persistRpcSessionFile(task.targetSessionId);
  if (!sessionFile) {
    throw new Error(`The conversation this prompt was scheduled for no longer exists (${task.targetSessionId})`);
  }
  const { session, realSessionId } = await startRpcSession(task.targetSessionId, sessionFile, task.cwd, {
    ...(task.model ? { initialModel: task.model } : {}),
    ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel as never } : {}),
    allowInitialModelFallback: true,
  });
  allowFileRoot(task.cwd);
  // The rewrite's branch, re-applied to the session as it opens: the leaf the composer moved
  // lives in a wrapper that has likely idled out by the moment this run runs.
  await branchTargetedSession(session as unknown as RunnerSession, task);
  // The id the registry reports is the id that session file carries. When it differs from the id
  // the composer stored, the conversation is still the one this run resolved: the file was found
  // **by** the stored id (a Send Later scheduled from a session whose file was not flushed yet).
  // Confirming it by resolving the reported id back to a path keeps the runner's guard aimed at
  // what it is for — an id that names a **different** conversation is never accepted here.
  const targetConfirmed = realSessionId === task.targetSessionId
    || (await resolveSessionPath(realSessionId)) === sessionFile;
  return { session: session as unknown as RunnerSession, sessionId: realSessionId, targetConfirmed };
}

/** The runner dependencies of a scheduler that lives in the session registry's own process. */
export const inProcessRunnerDeps: RunnerDeps = {
  now: () => new Date(),
  startSession: startRunSession,
  startTargetSession: startTargetRunSession,
};
