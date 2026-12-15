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
 *      (`session.persistFile`, the registry's `persistRpcSessionFile`);
 *   5. when that process cannot write it — a running daemon older than this app has no flush
 *      method at all — **this** process writes the file: a virtual session, the same header-only
 *      JSONL the wrapper's own first flush will print, laid at the path the wrapper named (its
 *      ghost path) so the wrapper's later flush extends that one file instead of minting a
 *      second, and the sidebar shows one conversation, not two (its scanner is keyed by file).
 *
 * A conversation with neither a file nor a live wrapper answers `null`: that is the deleted
 * case, and each caller keeps its own "this conversation is gone" sentence.
 *
 * The web-side runner seam (`runtime.ts`) calls this at the scheduled moment. The POST
 * `/api/scheduled-tasks` route calls it at **creation**: the chat a Send Later prompt was
 * scheduled from is live in the runtime right then, so the conversation gains its file while a
 * writer exists, and the run that fires after the wrapper is gone opens a conversation that
 * exists on disk. Scheduling into a conversation that can neither be found nor written is
 * refused at the gesture, not hours later in a run record nobody is watching.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { CURRENT_SESSION_VERSION, getAgentDir } from "@earendil-works/pi-coding-agent";

export interface TargetSessionFileDeps {
  resolveSessionPath: (sessionId: string) => Promise<string | null>;
  invalidateSessionListCache: () => void;
  /** The runtime's live report for the session (`session.exists`); `null` when it cannot be asked. */
  requestTargetState: (sessionId: string) => Promise<{ alive?: unknown; sessionFile?: unknown; cwd?: unknown } | null>;
  /** Ask the runtime to write the live wrapper's file (`session.persistFile`). */
  requestPersistFile: (sessionId: string) => Promise<{ sessionFile?: unknown } | null>;
  /**
   * Write the header-only file of a live wrapper its own process cannot write (the virtual
   * session). Answers the path it wrote, or null. Injected so the pass order stays testable.
   */
  writeVirtualSessionFile?: (target: VirtualSessionFileTarget) => string | null;
}

/** Everything the virtual write needs; every field is what the probe answered, not a guess. */
export interface VirtualSessionFileTarget {
  sessionId: string;
  /** The path the live wrapper itself named (`session.exists`), when it reported one. */
  preferredPath: string | null;
  /** The task's own cwd — the directory the file belongs in when no path was reported. */
  cwd: string | null;
  /** The wrapper's resolved cwd, for the header, when it reported one. */
  wrapperCwd: string | null;
}

export async function resolveTargetSessionFileWith(
  deps: TargetSessionFileDeps,
  targetSessionId: string,
  options: { cwd?: string | null } = {},
): Promise<string | null> {
  return (await probeTargetSessionFileWith(deps, targetSessionId, options)).sessionFile;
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
 * not-alive) from alive-unsaved (the wrapper is there, and neither its process nor the fallback
 * write produced a file) and unlearnable (the runtime answered nothing), so each caller says the
 * truth it actually has.
 */
export interface TargetSessionProbe {
  /** The conversation's file — found on disk, written by the wrapper's process, or virtual. */
  sessionFile: string | null;
  /** The wrapper answered alive, and no process produced its file. */
  wrapperAlive: boolean;
  /** The target's state could not be learned at all (the runtime answered nothing). */
  unlearnable: boolean;
}

export async function probeTargetSessionFileWith(
  deps: TargetSessionFileDeps,
  targetSessionId: string,
  options: { cwd?: string | null } = {},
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
  const livePath = typeof live.sessionFile === "string" && live.sessionFile ? live.sessionFile : null;
  if (live.alive === true && livePath && existsSync(livePath)) {
    return { sessionFile: livePath, wrapperAlive: false, unlearnable: false };
  }
  if (live.alive === true) {
    // Alive, and pi has never written its file: the conversation the reader opened a moment
    // ago and armed with Send Later. The process that owns the wrapper is asked to write it
    // first; a runtime of an older build has no such method, and its refusal lands on the
    // virtual write below — the same header-only file that wrapper's own first flush prints,
    // laid at the path it named. Only when neither produces a file is this the alive-unsaved
    // answer.
    const persisted = await deps.requestPersistFile(targetSessionId);
    if (typeof persisted?.sessionFile === "string" && existsSync(persisted.sessionFile)) {
      return { sessionFile: persisted.sessionFile, wrapperAlive: false, unlearnable: false };
    }
    if (deps.writeVirtualSessionFile) {
      const cwd = typeof options.cwd === "string" && options.cwd.trim() ? options.cwd.trim() : null;
      const wrapperCwd = typeof live.cwd === "string" && live.cwd ? live.cwd : null;
      const virtual = deps.writeVirtualSessionFile({
        sessionId: targetSessionId,
        preferredPath: livePath,
        cwd,
        wrapperCwd,
      });
      if (virtual && existsSync(virtual)) {
        // The listing this process serves must see the new file immediately: the sidebar row
        // is the conversation's face, and a cache that has not heard of it shows an armed Send
        // Later with no conversation to click.
        deps.invalidateSessionListCache();
        return { sessionFile: virtual, wrapperAlive: false, unlearnable: false };
      }
    }
    return { sessionFile: null, wrapperAlive: true, unlearnable: false };
  }
  return { sessionFile: null, wrapperAlive: false, unlearnable: false };
}

/** pi's own session id grammar (`assertValidSessionId`), kept as a guard, not a throw. */
const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/**
 * The path a header-only file for this conversation belongs at: pi's own encoding of the cwd
 * (`--<cwd>--` under `<agentDir>/sessions`) and its own file naming (`<ISO>_<id>.jsonl`),
 * matching `getDefaultSessionDirPath` in the installed pi SDK byte for byte.
 */
export function virtualSessionFilePath(
  sessionId: string,
  cwd: string,
  agentDir: string,
  timestamp = new Date(),
): string | null {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  if (!isAbsolute(cwd)) return null;
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const fileTimestamp = timestamp.toISOString().replace(/[:.]/g, "-");
  return join(agentDir, "sessions", safePath, `${fileTimestamp}_${sessionId}.jsonl`);
}

/**
 * Write the virtual session: the header-only JSONL a live wrapper has not printed yet.
 *
 * It is laid at the path the wrapper itself named (its ghost path) when the live report
 * carried one — guarded to sit under `<agentDir>/sessions` and to end with the session id —
 * so the wrapper's first real flush appends to this file and the conversation stays ONE file;
 * the sidebar scanner keys rows by file, and a second file with the same id is a second row
 * for one conversation. With no reported path, pi's own encoding derives it from the task's
 * cwd. The write is exclusive (`wx`): a file that already exists won the race, and that file
 * answers.
 */
export function writeVirtualTargetSessionFile(
  target: VirtualSessionFileTarget,
  agentDir = getAgentDir(),
): string | null {
  const sessionsRoot = join(agentDir, "sessions");
  let file: string | null = null;
  if (typeof target.preferredPath === "string" && target.preferredPath && SESSION_ID_RE.test(target.sessionId)) {
    const preferred = join(target.preferredPath); // normalize
    const rel = preferred.startsWith(sessionsRoot + sep) ? preferred.slice(sessionsRoot.length + 1) : null;
    if (rel && !rel.split(sep).includes("..") && rel.endsWith(`_${target.sessionId}.jsonl`)) {
      file = preferred;
    }
  }
  if (!file && typeof target.cwd === "string" && target.cwd) {
    file = virtualSessionFilePath(target.sessionId, target.cwd, agentDir);
  }
  if (!file) return null;
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: target.sessionId,
    timestamp: new Date().toISOString(),
    cwd: typeof target.wrapperCwd === "string" && target.wrapperCwd ? target.wrapperCwd : target.cwd,
  };
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${JSON.stringify(header)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    // EEXIST is the file winning the race; anything else is a refusal to write.
    if ((error as { code?: string } | null)?.code !== "EEXIST") return null;
  }
  return existsSync(file) ? file : null;
}

/**
 * The web process's deps: the path cache of this process, then the wrapper of **whichever
 * process holds it**. The agent routes create sessions through the runtime, and they fall back
 * to this process's registry when the runtime is absent (the documented split-brain of a
 * desktop launch: this web answers routes while a gateway-runtime holds the scheduler lease).
 * A live wrapper in this registry is read and flushed right here ("getLiveRpcSession" and
 * "persistRpcSessionFile", the same pair the web-side runner seam uses), so a brand-new chat
 * held by this process gains its file without a runtime. Only when no wrapper answers here is
 * the runtime asked; and when neither can produce the file, the virtual write lays it.
 */
async function webTargetSessionFileDeps(): Promise<TargetSessionFileDeps> {
  const [sessionReader, runtimeClient, rpcManager] = await Promise.all([
    import("../session-reader"),
    import("../runtime-client"),
    import("../rpc-manager"),
  ]);
  const { resolveSessionPath, invalidateSessionListCache } = sessionReader;
  const { requestRuntime } = runtimeClient;
  const liveHere = (sessionId: string) => {
    try {
      return rpcManager.getLiveRpcSession(sessionId) ?? null;
    } catch {
      return null;
    }
  };
  return {
    resolveSessionPath,
    invalidateSessionListCache,
    requestTargetState: async (sessionId) => {
      const wrapper = liveHere(sessionId);
      if (wrapper) {
        return {
          alive: true,
          sessionFile: typeof wrapper.sessionFile === "string" ? wrapper.sessionFile : null,
          cwd: typeof wrapper.cwd === "string" ? wrapper.cwd : "",
        };
      }
      return requestRuntime<{ alive?: unknown; sessionFile?: unknown; cwd?: unknown }>(
        "session.exists",
        { sessionId },
        { timeoutMs: 5_000, retries: 0 },
      ).catch(() => null);
    },
    requestPersistFile: async (sessionId) => {
      if (liveHere(sessionId)) {
        try {
          return { sessionFile: rpcManager.persistRpcSessionFile(sessionId) };
        } catch {
          return null;
        }
      }
      return requestRuntime<{ sessionFile?: unknown }>(
        "session.persistFile",
        { sessionId },
        { timeoutMs: 5_000, retries: 0 },
      ).catch(() => null);
    },
    writeVirtualSessionFile: (target) => writeVirtualTargetSessionFile(target),
  };
}

/** The web process's binding: the file of the target conversation, or null. */
export async function resolveTargetSessionFile(
  targetSessionId: string,
  options: { cwd?: string | null } = {},
): Promise<string | null> {
  return resolveTargetSessionFileWith(await webTargetSessionFileDeps(), targetSessionId, options);
}

/** The web process's binding with the three answers kept apart (the create gate's sentence). */
export async function probeTargetSessionFile(
  targetSessionId: string,
  options: { cwd?: string | null } = {},
): Promise<TargetSessionProbe> {
  return probeTargetSessionFileWith(await webTargetSessionFileDeps(), targetSessionId, options);
}
