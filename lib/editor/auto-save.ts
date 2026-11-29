/**
 * The editor's auto-save, as a machine with no React in it.
 *
 * The viewer used to keep auto-save in three pieces of component state: a
 * debounce effect, a `saveDraft` that read the buffer out of a ref when it
 * started, and a `setSaveState` on every branch of the response. That lost work.
 * The race had a name in the code review and a shape in the wild:
 *
 *   1. The reader types `a`. One second later the save starts: the request
 *      carries `a`, the chip says "Saving…".
 *   2. While the request is in flight the reader types `ab`.
 *   3. The response for `a` arrives. `saveDraft` cleared the draft — the buffer
 *      was read at step 1, and clearing it is how a save says "the disk has this
 *      now". The typed `b` was in the buffer, not on the disk, and the editor's
 *      value sync replaced the model with the older text. The keystroke was gone.
 *
 * A second race is the same shape with two requests: a save for `a` and a save
 * for `ab` run at the same time, `ab` lands first, `a` lands second — the disk
 * holds the older text, and the modification time the viewer keeps is the one the
 * *older* response carried, so the next save is refused as a conflict against a
 * file the editor itself wrote.
 *
 * So the machine is explicit about three things the component cannot be:
 *
 *  - **A document revision.** Every content change is a revision. A save carries
 *    the revision it wrote, and the disk is only "up to date" at that revision.
 *  - **One save per file.** A save is in flight or it is not. A request while one
 *    runs is a *queued* request, never an overlapping one, and the queued request
 *    always writes the newest buffer, never the one that was current when it was
 *    asked for.
 *  - **An answer only counts for the save it answers.** A response whose token is
 *    no longer the in-flight one — because the file was switched, the buffer was
 *    reloaded, the reader pressed Save again, or the tab closed mid-flush — cannot
 *    touch the base time, the buffer, or the chip.
 *
 * What it deliberately does not do: retry on a conflict or an error. A refused
 * write is news the reader acts on (the bar's Reload and Overwrite), and a
 * one-second retry loop against a read-only file or a full disk is a machine gun
 * pointed at the server.
 */

import { perf } from "../perf-marks";

export type AutoSavePhase = "clean" | "dirty" | "saving" | "saved" | "conflict" | "error";

/** The viewer's write: the route's answer, in the shape the editor cares about. */
export interface AutoSaveWriteResult {
  ok: boolean;
  /** The file's modification time after the write, as the read path reports it. */
  mtime?: string | null;
  /** `CONFLICT` for a file that moved on disk; anything else is an ordinary failure. */
  code?: string;
  message?: string;
}

export interface AutoSaveEnv {
  /**
   * Write `content` to the file. `baseMtime` is the disk time the buffer was read
   * at, and the only thing standing between a stale buffer and somebody else's
   * write. A rejected promise is treated as an ordinary failure.
   */
  write: (content: string, baseMtime: string | null, opts: { overwrite: boolean }) => Promise<AutoSaveWriteResult>;
  /** The disk now holds exactly `content` and the buffer has not moved since. */
  onSettled: (content: string, mtime: string | null) => void;
  /**
   * A save completed for content the buffer has since moved past. The disk holds
   * `content` and the new `mtime`; the buffer is newer and stays. The viewer must
   * not clear it and must not re-read the file.
   */
  onStaleSave: (content: string, mtime: string | null) => void;
  /** What the toolbar's chip says. */
  onPhase: (phase: AutoSavePhase, message: string | null) => void;
  /** A clock the tests own. */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** The quiet period after the last keystroke. */
  delayMs?: number;
  /**
   * Whether this document may save itself at all. The viewer's temp file has no
   * path to write, and a buffer is only auto-saved while the editor owns it. An
   * explicit `save` press is not gated: the caller decides when a press counts.
   */
  enabled?: () => boolean;
}

export interface AutoSaveStats {
  writes: number;
  /** Responses dropped because the save they answered was no longer the running one. */
  staleDropped: number;
  /** Saves started because the buffer moved while a save was in flight. */
  followUps: number;
  /** Requests folded into the queued save while one was in flight. */
  queued: number;
  conflicts: number;
  errors: number;
}

export interface AutoSaveDocument {
  /** The buffer changed. `null` means the buffer *is* the disk (clean). */
  setContent(content: string | null): void;
  /** The file was read: `mtime` is the disk time the buffer's text came from. */
  setBase(mtime: string | null): void;
  /** The base time the next write goes out with. */
  base(): string | null;
  /** Save now. Returns whether a write went out and succeeded; a queued save returns false. */
  save(opts?: { overwrite?: boolean }): Promise<boolean>;
  /**
   * The document is going away (a tab switch, a close, an unmount). A pending
   * buffer is written first when `flush` is asked for, and any answer that is
   * still on its way is dropped.
   */
  stop(opts?: { flush?: boolean }): Promise<void>;
  phase(): AutoSavePhase;
  /** True when the buffer holds something the disk does not. */
  isPending(): boolean;
  stats(): AutoSaveStats;
}

const defaultSetTimer = (callback: () => void, ms: number) => setTimeout(callback, ms);
const defaultClearTimer = (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>);

/** The editor's default: one second after the last keystroke. */
export const AUTO_SAVE_DEBOUNCE_MS = 1_000;

export function createAutoSave(env: AutoSaveEnv): AutoSaveDocument {
  const setTimer = env.setTimer ?? defaultSetTimer;
  const clearTimer = env.clearTimer ?? defaultClearTimer;
  const delayMs = env.delayMs ?? AUTO_SAVE_DEBOUNCE_MS;
  const enabled = env.enabled ?? (() => true);

  let content: string | null = null;
  /** Bumped by every content change. A save names the revision it wrote. */
  let revision = 0;
  /** The newest revision the disk is known to hold. */
  let savedRevision = 0;
  let baseMtime: string | null = null;
  let currentPhase: AutoSavePhase = "clean";
  let timer: unknown = null;
  let token = 0;
  let inFlight: { token: number; revision: number; content: string; overwrite: boolean } | null = null;
  let inFlightPromise: Promise<boolean> | null = null;
  let queued: { overwrite: boolean; press?: boolean; flush?: boolean } | null = null;
  /** True while `onSettled` runs, so the viewer clearing the buffer is not read as new typing. */
  let settling = false;
  let stopped = false;

  const stats: AutoSaveStats = { writes: 0, staleDropped: 0, followUps: 0, queued: 0, conflicts: 0, errors: 0 };

  const phase = (next: AutoSavePhase, message: string | null = null) => {
    currentPhase = next;
    env.onPhase(next, message);
  };

  const unschedule = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const schedule = () => {
    unschedule();
    timer = setTimer(() => {
      timer = null;
      void pump();
    }, delayMs);
  };

  const start = (overwrite: boolean): Promise<boolean> => {
    if (content === null) return Promise.resolve(false);
    if (inFlight) {
      // One write per file. The queued request is not a snapshot: when it runs it
      // reads the buffer of that moment, which is what a Save press means.
      queued = { overwrite: queued?.overwrite === true || overwrite, press: true, flush: queued?.flush === true };
      stats.queued += 1;
      return Promise.resolve(false);
    }
    unschedule();
    const write = token += 1;
    inFlight = { token: write, revision, content, overwrite };
    stats.writes += 1;
    phase("saving", null);
    // A save's own milliseconds, next to the editor's: the typist's felt pause is
    // the quiet period plus this request, and the queue behind it.
    const done = perf.start("editor.save", { bytes: content.length, overwrite });
    const running = env.write(inFlight.content, baseMtime, { overwrite })
      .then((result) => {
        done({ ok: result.ok, code: result.ok ? "wrote" : result.code ?? "failed" });
        return settle(write, result);
      }, (error: unknown) => {
        done({ ok: false, code: "threw" });
        return settle(write, {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    inFlightPromise = running;
    return running;
  };

  const settle = (write: number, result: AutoSaveWriteResult): boolean => {
    const mine = inFlight && inFlight.token === write ? inFlight : null;
    if (!mine) {
      // A response for a save this document no longer has running: the file was
      // switched, the buffer reloaded, or the tab closed mid-flush. None of the
      // document's facts may move.
      stats.staleDropped += 1;
      return false;
    }
    inFlight = null;
    if (stopped) {
      stats.staleDropped += 1;
      return false;
    }
    if (!result.ok) {
      if (result.code === "CONFLICT") {
        stats.conflicts += 1;
        // The buffer stays. The bar offers Reload and Overwrite, and typing does
        // not restart a save against a file the server has refused.
        phase("conflict", result.message ?? "The file changed on disk.");
        return false;
      }
      stats.errors += 1;
      phase("error", result.message ?? "The save failed.");
      return false;
    }

    const mtime = result.mtime ?? null;
    if (mtime !== null) baseMtime = mtime;
    savedRevision = Math.max(savedRevision, mine.revision);

    /**
     * The disk moved; decide what the buffer does next. It is newer than what was
     * written, so it is written again on the same quiet period (a tab closing
     * flushes at once). A Save press queued during this write runs now.
     */
    const afterWrite = () => {
      const next = queued;
      queued = null;
      if (content !== null && savedRevision !== revision) {
        stats.followUps += 1;
        if (next?.press === true || next?.flush === true) {
          // A Save press (or a closing tab's flush) is a demand, not a quiet
          // period: write the buffer now.
          void start(next.overwrite).catch(() => false);
        } else {
          phase("dirty", null);
          schedule();
        }
        return;
      }
      if (next) void start(next.overwrite).catch(() => false);
    };

    if (content !== null && (revision !== mine.revision || content !== mine.content)) {
      // The disk has what was written; the buffer is newer. Say so to the viewer
      // (it keeps the buffer and re-bases the next write) and queue the follow-up.
      env.onStaleSave(mine.content, mtime);
      phase("dirty", null);
      afterWrite();
      return true;
    }
    if (content === null) {
      // The buffer was cleared (a reload, a revert) while the write ran. Nothing
      // to publish; the answer's mtime is still the disk's, and it was applied.
      phase("clean", null);
      afterWrite();
      return true;
    }
    settling = true;
    try {
      env.onSettled(mine.content, mtime);
    } finally {
      settling = false;
    }
    phase("saved", null);
    afterWrite();
    return true;
  };

  const pump = async (): Promise<boolean> => {
    if (inFlight) {
      queued = queued ?? { overwrite: false };
      return false;
    }
    if (content === null || savedRevision === revision) return false;
    if (!enabled()) return false;
    if (currentPhase === "conflict" || currentPhase === "error") return false;
    return start(false);
  };

  return {
    setContent(next) {
      if (next === content) return;
      content = next;
      revision += 1;
      if (next === null) {
        // The buffer is the disk's text again (a revert, a reload, a settle).
        savedRevision = revision;
        queued = null;
        unschedule();
        if (!settling) phase("clean", null);
        return;
      }
      if (settling) return;
      // A refused write stays refused: the bar keeps its Reload / Overwrite words,
      // and typing does not restart a save against a file the server refused.
      if (currentPhase === "conflict" || currentPhase === "error") return;
      phase("dirty", null);
      if (inFlight) {
        // The follow-up is decided by the response, which knows what the disk holds.
        queued = queued ?? { overwrite: false };
        return;
      }
      if (!enabled()) return;
      schedule();
    },

    setBase(mtime) {
      baseMtime = mtime;
    },

    base() {
      return baseMtime;
    },

    save(opts = {}) {
      if (inFlight) {
        queued = { overwrite: queued?.overwrite === true || opts.overwrite === true, press: true, flush: queued?.flush === true };
        stats.queued += 1;
        return Promise.resolve(false);
      }
      if (content === null) return Promise.resolve(false);
      // A press is a press: an Overwrite asked for during a conflict must run even
      // though the loop is shut.
      if (opts.overwrite === true) return start(true);
      return pump();
    },

    async stop(opts = {}) {
      unschedule();
      const pending = () => content !== null && savedRevision !== revision;
      if (opts.flush && pending()) {
        // A tab closing with edits in the buffer writes them. Each round is one
        // write: the running one, then the buffer it left behind, until the disk
        // and the buffer agree. Nothing here overlaps — the machine serializes.
        for (let round = 0; round < 8 && pending(); round += 1) {
          if (inFlightPromise) {
            // The running write is for an older buffer. Note the intent; its
            // settle re-bases the document and starts the write that follows.
            queued = { overwrite: queued?.overwrite === true, press: queued?.press === true, flush: true };
            await inFlightPromise.catch(() => false);
            continue;
          }
          if (inFlight) continue;
          if (currentPhase === "conflict" || currentPhase === "error") break;
          unschedule();
          await start(queued?.overwrite === true).catch(() => false);
        }
      }
      queued = null;
      // Anything still on its way is no longer this document's business.
      token += 1;
      inFlight = null;
      inFlightPromise = null;
      stopped = true;
    },

    phase() {
      return currentPhase;
    },

    isPending() {
      return content !== null && savedRevision !== revision;
    },

    stats() {
      return { ...stats };
    },
  };
}
