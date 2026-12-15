import { branchTargetedSession } from "./runner";
import { resolveTargetSessionFileWith, type TargetSessionFileDeps } from "./target-file";
import type { RunnerDeps, RunnerSession } from "./runner";

/**
 * Wires the runner to the runtime client. The module is imported on first use so
 * that starting the scheduler at server boot stays cheap - and the module it loads
 * is the client, not the session registry: a scheduled task is a run of a session
 * the Pi SDK runtime owns, so the scheduler asks that process to start it. The
 * schedule, the lease and the run index stay here; the AgentSession never does.
 */
export const liveRunnerDeps: RunnerDeps = {
  now: () => new Date(),
  async startSession(cwd, options) {
    const [{ startRpcSession }, { allowFileRoot }, { invalidateSessionListCache }] = await Promise.all([
      import("../runtime-client"),
      import("../file-access"),
      import("../session-reader"),
    ]);
    // A one-time key: concurrent starts sharing a key would be merged into one session.
    const { session, realSessionId } = await startRpcSession(`__scheduled__${crypto.randomUUID()}`, "", cwd, {
      toolNames: options.toolNames,
      ...(options.initialModel ? { initialModel: options.initialModel } : {}),
      ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel as never } : {}),
      allowInitialModelFallback: options.allowInitialModelFallback,
    });
    allowFileRoot(cwd);
    invalidateSessionListCache();
    return { session: session as unknown as RunnerSession, sessionId: realSessionId };
  },
  /**
   * Send Later: prompt a conversation the reader already has. The session is opened the way
   * the web app opens one (id plus its file), and its own tools, name and history are left
   * as they are — the run adds a prompt, nothing else. A conversation that has been deleted
   * is an ordinary failed run, said in the run's own record.
   *
   * The file is looked for by the four passes of `resolveTargetSessionFileWith` (see
   * `target-file.ts`): this process's path cache checked against the disk, a retry past that
   * cache, the runtime's live wrapper and the file it reports, and — when the wrapper is alive
   * and reports no file — the runtime asked to write it. Only a conversation with neither a
   * file nor a live wrapper is gone. (`target-file.ts` explains why every cached path is
   * checked against the disk, and why the POST creation now flushes the same way, so a moment
   * that arrives after the wrapper is released still finds the conversation on disk.)
   */
  async startTargetSession(task) {
    if (!task.targetSessionId) throw new Error("A targeted run needs a target session id");
    const [runtimeClient, sessionReader, fileAccess] = await Promise.all([
      import("../runtime-client"),
      import("../session-reader"),
      import("../file-access"),
    ]);
    const { startRpcSession, requestRuntime } = runtimeClient;
    const { resolveSessionPath, invalidateSessionListCache } = sessionReader;
    const { allowFileRoot } = fileAccess;
    const targetSessionId = task.targetSessionId;
    const deps: TargetSessionFileDeps = {
      resolveSessionPath,
      invalidateSessionListCache,
      requestTargetState: (sessionId) =>
        requestRuntime<{ alive?: unknown; sessionFile?: unknown }>(
          "session.exists",
          { sessionId },
          { timeoutMs: 5_000, retries: 0 },
        ).catch(() => null),
      requestPersistFile: (sessionId) =>
        requestRuntime<{ sessionFile?: unknown }>(
          "session.persistFile",
          { sessionId },
          { timeoutMs: 5_000, retries: 0 },
        ).catch(() => null),
    };
    const sessionFile = await resolveTargetSessionFileWith(deps, targetSessionId);
    if (!sessionFile) {
      throw new Error(`The conversation this prompt was scheduled for no longer exists (${targetSessionId})`);
    }
    const { session, realSessionId } = await startRpcSession(targetSessionId, sessionFile, task.cwd, {
      ...(task.model ? { initialModel: task.model } : {}),
      ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel as never } : {}),
      allowInitialModelFallback: true,
    });
    allowFileRoot(task.cwd);
    invalidateSessionListCache();
    // The rewrite's branch, re-applied as the session opens: pi's leaf is memory-only, so the
    // branch the reader moved when they scheduled the prompt is gone from a session opened fresh.
    await branchTargetedSession(session as unknown as RunnerSession, task);
    // The id the registry reports is the id that session file carries. When it differs from the id
    // the composer stored, the conversation is still the one this run resolved: the file was found
    // **by** the stored id (a Send Later scheduled from a session whose file was not flushed yet).
    // Confirming it by resolving the reported id back to a path keeps the runner's guard aimed at
    // what it is for — an id that names a **different** conversation is never accepted here.
    const targetConfirmed = realSessionId === targetSessionId
      || (await resolveSessionPath(realSessionId)) === sessionFile;
    return { session: session as unknown as RunnerSession, sessionId: realSessionId, targetConfirmed };
  },
};
