/**
 * The file of the conversation a targeted Send Later run prompts.
 *
 * A targeted task delivers its prompt into a conversation the reader chose, and every process
 * that opens one reaches it by its **file**. Two facts about that file shape this module:
 *
 *   - pi delays a session's first JSONL flush until a user or assistant message exists, so the
 *     chat created for a Send Later prompt (zero messages, zero flushes) has **no file** while
 *     its wrapper is alive;
 *   - a wrapper is released long before a moment hours out arrives — a page's release on switch,
 *     the idle timeout, the memory valve. A run that can only find the conversation through a
 *     **live** wrapper is a Send Later that dies with the wrapper.
 *
 * So the answer is the file, written at the moments that can write it:
 *
 *   1. this process's path cache, checked against the disk — an entry naming a file that never
 *      existed is the ghost path pi's `open()` mints a brand-new session at, and it counts as
 *      no file (the same guard `in-process.ts` makes);
 *   2. a retry past that cache — the runtime writes a new conversation's first file, and this
 *      process's listing is the one that has not seen it;
 *   3. the runtime's **live** wrapper and the file it reports;
 *   4. when the wrapper is alive and reports **no** file — ask that process to write it
 *      (`session.persistFile`, the registry's `persistRpcSessionFile`).
 *
 * A conversation with neither a file nor a live wrapper answers `null`: that is the deleted case,
 * and each caller keeps its own "this conversation is gone" sentence.
 *
 * The web-side runner seam (`runtime.ts`) calls this at the scheduled moment. The POST
 * `/api/scheduled-tasks` route calls it at **creation**: the chat a Send Later prompt was
 * scheduled from is live in the runtime right then, so the conversation gains its file while a
 * writer exists, and the run that fires after the wrapper is gone opens a conversation that
 * exists on disk. Scheduling into a conversation that can neither be found nor written is
 * refused at the gesture, not hours later in a run record nobody is watching.
 */
import { existsSync } from "node:fs";

export interface TargetSessionFileDeps {
  resolveSessionPath: (sessionId: string) => Promise<string | null>;
  invalidateSessionListCache: () => void;
  /** The runtime's live report for the session (`session.exists`); `null` when it cannot be asked. */
  requestTargetState: (sessionId: string) => Promise<{ alive?: unknown; sessionFile?: unknown } | null>;
  /** Ask the runtime to write the live wrapper's file (`session.persistFile`). */
  requestPersistFile: (sessionId: string) => Promise<{ sessionFile?: unknown } | null>;
}

/**
 * The four passes, with the process's reads handed in. Pure of sockets and caches so the pass
 * order is testable; the binding below is the web process's one use of it.
 */
export async function resolveTargetSessionFileWith(
  deps: TargetSessionFileDeps,
  targetSessionId: string,
): Promise<string | null> {
  return (await probeTargetSessionFileWith(deps, targetSessionId)).sessionFile;
}

/**
 * The resolution's three answers, kept apart on purpose.
 *
 * The web process's connection to the runtime and the runtime's own build both vary under this
 * route, and "I could not learn the target's state" is a different fact from "the target is
 * gone": a brand-new chat whose wrapper is alive but whose file the running (older, methodless)
 * runtime refuses to write, and a runtime that does not answer at all, were both reported to the
 * reader as "The conversation this prompt was scheduled for no longer exists" — a lie about a
 * conversation that is on screen. The probe separates confirmed-gone (no file, wrapper answered
 * not-alive) from alive-unsaved (the wrapper is there, the flush failed) and unlearnable (the
 * runtime answered nothing), so each caller says the truth it actually has.
 */
export interface TargetSessionProbe {
  /** The conversation's file — found on disk, or written by the live wrapper's process. */
  sessionFile: string | null;
  /** The wrapper answered alive, and its process did not write the file. */
  wrapperAlive: boolean;
  /** The target's state could not be learned at all (the runtime answered nothing). */
  unlearnable: boolean;
}

export async function probeTargetSessionFileWith(
  deps: TargetSessionFileDeps,
  targetSessionId: string,
): Promise<TargetSessionProbe> {
  const onDisk = (path: string | null): string | null => (path && existsSync(path) ? path : null);
  let sessionFile = onDisk(await deps.resolveSessionPath(targetSessionId));
  if (!sessionFile) {
    deps.invalidateSessionListCache();
    sessionFile = onDisk(await deps.resolveSessionPath(targetSessionId));
  }
  if (sessionFile) return { sessionFile, wrapperAlive: false, unlearnable: false };
  const live = await deps.requestTargetState(targetSessionId);
  if (live === null) return { sessionFile: null, wrapperAlive: false, unlearnable: true };
  const liveFile = live.alive === true && typeof live.sessionFile === "string" ? live.sessionFile : null;
  if (liveFile && existsSync(liveFile)) return { sessionFile: liveFile, wrapperAlive: false, unlearnable: false };
  if (live.alive === true) {
    // Alive, and pi has never written its file: the conversation the reader opened a moment
    // ago and armed with Send Later. The process that owns the wrapper is the only writer of
    // that file; a runtime of an older build has no such method, and its refusal is the
    // alive-unsaved answer, not a vanished conversation.
    const persisted = await deps.requestPersistFile(targetSessionId);
    if (typeof persisted?.sessionFile === "string" && existsSync(persisted.sessionFile)) {
      return { sessionFile: persisted.sessionFile, wrapperAlive: false, unlearnable: false };
    }
    return { sessionFile: null, wrapperAlive: true, unlearnable: false };
  }
  return { sessionFile: null, wrapperAlive: false, unlearnable: false };
}

/** The web process's deps: the path cache of this process, the wrapper of the runtime's. */
async function webTargetSessionFileDeps(): Promise<TargetSessionFileDeps> {
  const [sessionReader, runtimeClient] = await Promise.all([
    import("../session-reader"),
    import("../runtime-client"),
  ]);
  const { resolveSessionPath, invalidateSessionListCache } = sessionReader;
  const { requestRuntime } = runtimeClient;
  return {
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
}

/** The web process's binding: the file of the target conversation, or null. */
export async function resolveTargetSessionFile(targetSessionId: string): Promise<string | null> {
  return resolveTargetSessionFileWith(await webTargetSessionFileDeps(), targetSessionId);
}

/** The web process's binding with the three answers kept apart (the create gate's sentence). */
export async function probeTargetSessionFile(targetSessionId: string): Promise<TargetSessionProbe> {
  return probeTargetSessionFileWith(await webTargetSessionFileDeps(), targetSessionId);
}
