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
 * holds the older text, and the base the viewer keeps is the one the *older*
 * response carried, so the next save is refused as a conflict against a file the
 * editor itself wrote.
 *
 * A third race is the one the "the file changed on disk" report turned out to be,
 * and it is neither of the two above: it is a **read**. Every accepted save ended
 * with a confirmation read of the file, and that read answered with the
 * modification time the server had stat'd *before* the next save landed. The
 * viewer wrote that older time into the base, the next write went out against a
 * time the disk had left behind, and the route refused it — a conflict with a
 * modification nobody made, produced by the app's own confirmation of its own
 * save. The faster the typing, the more confirmation reads were in the air, which
 * is why it read as "when I type quickly".
 *
 * So the machine is explicit about four things the component cannot be:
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
 *    touch the base, the buffer, or the chip.
 *  - **A base the disk cannot fall behind.** The base is the exact content version
 *    the last write produced (lib/file-version-stamp.ts), and the machine hands it
 *    to the write itself, so no closure can be a beat stale. A read may move the
 *    base only forward: an answer older than what a completed write already
 *    reported is a late letter about a world that no longer exists, and it is
 *    dropped.
 *
 * What it deliberately does not do: retry on a conflict or an error. A refused
 * write is news the reader acts on (the bar's Reload and Overwrite), and a
 * one-second retry loop against a read-only file or a full disk is a machine gun
 * pointed at the server.
 */

import { perf } from "../perf-marks";
import { stampIsNotOlderThan } from "../file-version-stamp";

export type AutoSavePhase = "clean" | "dirty" | "saving" | "saved" | "conflict" | "error";

/**
 * The disk's state the next write is compared against. `version` is compared for
 * equality by the server; `mtimeMs` only orders two answers, where a rounding
 * difference is harmless.
 */
export interface AutoSaveBase {
  version: string | null;
  mtimeMs: number;
}

/** A base, in the loose shape a caller has: the read's payload, the watcher's frame. */
export interface AutoSaveBaseInput {
  version?: string | null;
  mtime?: string | null;
  mtimeMs?: number | null;
}

/** The viewer's write: the route's answer, in the shape the editor cares about. */
export interface AutoSaveWriteResult {
  ok: boolean;
  /**
   * The file's stamp after the write, as the write endpoint reports it. The machine
   * makes this the base in the same step that clears the draft, so the disk and the
   * base move together.
   */
  base?: AutoSaveBase | null;
  /** `CONFLICT` for a file that moved on disk; anything else is an ordinary failure. */
  code?: string;
  message?: string;
}

export interface AutoSaveEnv {
  /**
   * Write `content` to the file. `base` is the version the machine believes the disk
   * holds, and the only thing standing between a stale buffer and somebody else's
   * write. The machine passes it, so the request always carries the version the
   * machine decided on — not one a closure picked up an hour ago.
   * A rejected promise is treated as an ordinary failure.
   */
  write: (content: string, base: AutoSaveBase | null, opts: { overwrite: boolean }) => Promise<AutoSaveWriteResult>;
  /** The disk now holds exactly `content` and the buffer has not moved since. */
  onSettled: (content: string, base: AutoSaveBase | null) => void;
  /**
   * A save completed for content the buffer has since moved past. The disk holds
   * `content` and the new base; the buffer is newer and stays. The viewer must
   * not clear it and must not re-read the file.
   */
  onStaleSave: (content: string, base: AutoSaveBase | null) => void;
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
  /**
   * Whether the machine may write **on its own**: the quiet-period timer, the
   * follow-up a write leaves behind, and the flush a closing tab asks for. This is
   * where Settings › Editor › Auto save lands
   * (`lib/editor/auto-save-settings.ts`).
   *
   * It is a second gate, kept apart from `enabled` on purpose. `enabled` answers
   * "can this document be written where it lies" — a scratch buffer with no writer,
   * a paused editor: no save of any kind. This one answers "may we do it without
   * being asked" — and a reader who switched auto save off still presses Cmd+S, so
   * `save()` is never gated by it.
   */
  autoEnabled?: () => boolean;
  /** Called when a base a caller offered was refused as older than the disk. */
  onStaleBase?: (offered: AutoSaveBase | null, kept: AutoSaveBase | null) => void;
  /**
   * The resolved path this buffer writes to. The same file open in two viewers means
   * two machines over one file: `pathKey` puts their writes in one serial slot at the
   * path and hands every landed write's stamp to the peers, so a sibling's save moves
   * the other machine's base instead of manufacturing a CONFLICT against it.
   */
  pathKey?: () => string | null;
}

/**
 * The shared half of the machine: the write slot and the peer list per resolved path.
 * Machines are per viewer (each owns a buffer, a timer, its editor's callbacks); the
 * disk is per path, and it is the disk that the version rule guards.
 */
interface PathPeer { acceptPeerStamp(stamp: AutoSaveBase | null): void }
const pathPeers = new Map<string, Set<PathPeer>>();
interface PathSlot { active: boolean; waiting: Array<() => void> }
const pathSlots = new Map<string, PathSlot>();
function withPathSlot<T>(path: string, run: () => Promise<T>): Promise<T> {
  let slot = pathSlots.get(path);
  if (!slot) {
    slot = { active: false, waiting: [] };
    pathSlots.set(path, slot);
  }
  const owner = slot;
  const finish = () => {
    owner.active = false;
    owner.waiting.shift()?.();
    if (!owner.active && owner.waiting.length === 0 && pathSlots.get(path) === owner) {
      pathSlots.delete(path);
    }
  };
  return new Promise<T>((resolve, reject) => {
    const begin = () => {
      owner.active = true;
      run().then(
        (value) => { finish(); resolve(value); },
        (error: unknown) => { finish(); reject(error); },
      );
    };
    if (!owner.active) begin();
    else owner.waiting.push(begin);
  });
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
  /** Bases refused because they described a file older than the one already known. */
  staleBases: number;
}

export interface AutoSaveDocument {
  /** The buffer changed. `null` means the buffer *is* the disk (clean). */
  setContent(content: string | null): void;
  /**
   * The disk's version, as a read, a watcher frame, or a completed write reports it.
   *
   * `authoritative` is for the answers that cannot be stale: the write's own response,
   * the first read of a document, a watcher frame naming a version the viewer has seen
   * and accepted. Every other caller — a confirmation read that was in the air when the
   * next save landed — is taken only when it is not older than what is already known.
   */
  setBase(base: AutoSaveBase | null, opts?: { authoritative?: boolean }): void;
  /** The base the next write goes out with. */
  base(): AutoSaveBase | null;
  /** Save now. Returns whether a write went out and succeeded; a queued save returns false. */
  save(opts?: { overwrite?: boolean }): Promise<boolean>;
  /**
   * The document is going away (a tab switch, a close, an unmount). A pending
   * buffer is written first when `flush` is asked for, and any answer that is
   * still on its way is dropped.
   */
  stop(opts?: { flush?: boolean }): Promise<void>;
  /**
   * The document is alive again under the same machine.
   *
   * A React development mount runs every effect's cleanup and setup once more
   * (`StrictMode`), and the cleanup is `stop()`. Without this, the machine a mount
   * had just created was permanently stopped: every write still reached the disk,
   * but its answer was dropped, so the base never moved, the buffer was never
   * cleared, and the file watcher's frame for the app's own save read as an outside
   * change — "the file changed on disk while you were editing", on a file the app
   * had written itself. `activate()` is the setup half: it re-opens the machine and
   * re-arms the quiet period the stop cleared, so a buffer the seed could not
   * schedule (an unchanged `setContent` is a no-op) is written by itself again.
   */
  activate(): void;
  phase(): AutoSavePhase;
  /** True when the buffer holds something the disk does not. */
  isPending(): boolean;
  stats(): AutoSaveStats;
}

const defaultSetTimer = (callback: () => void, ms: number) => setTimeout(callback, ms);
const defaultClearTimer = (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>);

/** The editor's default: one second after the last keystroke. */
export const AUTO_SAVE_DEBOUNCE_MS = 1_000;

/** A read's payload, a watcher's frame, a write's answer — all into one base. */
export function baseFromStamp(input: AutoSaveBaseInput | null | undefined): AutoSaveBase | null {
  if (!input) return null;
  const fromIso = typeof input.mtime === "string" ? Date.parse(input.mtime) : Number.NaN;
  const mtimeMs = Number.isFinite(input.mtimeMs ?? Number.NaN)
    ? Math.trunc(input.mtimeMs as number)
    : (Number.isFinite(fromIso) ? fromIso : 0);
  const version = typeof input.version === "string" ? input.version : null;
  if (version === null && mtimeMs === 0) return null;
  return { version, mtimeMs };
}

export function createAutoSave(env: AutoSaveEnv): AutoSaveDocument {
  const setTimer = env.setTimer ?? defaultSetTimer;
  const clearTimer = env.clearTimer ?? defaultClearTimer;
  const delayMs = env.delayMs ?? AUTO_SAVE_DEBOUNCE_MS;
  const enabled = env.enabled ?? (() => true);
  const autoEnabled = env.autoEnabled ?? (() => true);

  let content: string | null = null;
  /** Bumped by every content change. A save names the revision it wrote. */
  let revision = 0;
  /** The newest revision the disk is known to hold. */
  let savedRevision = 0;
  let base: AutoSaveBase | null = null;
  let currentPhase: AutoSavePhase = "clean";
  let timer: unknown = null;
  let token = 0;
  let inFlight: {
    token: number;
    revision: number;
    content: string;
    overwrite: boolean;
    base: AutoSaveBase | null;
    /** The shared slot this write was serialized at, so its stamp reaches the peers of that path. */
    path: string | null;
    /** True once the request left through the slot; before that, a peer's stamp is its base. */
    sent: boolean;
  } | null = null;
  let inFlightPromise: Promise<boolean> | null = null;
  let queued: { overwrite: boolean; press?: boolean; flush?: boolean } | null = null;
  /** True while `onSettled` runs, so the viewer clearing the buffer is not read as new typing. */
  let settling = false;
  let stopped = false;
  /**
   * Which life this machine is in. `stop()` names the life it is ending; `activate()`
   * starts a new one. A stop whose life is no longer the current one is a cleanup
   * React re-ran on a mount that stayed alive (`StrictMode`), and it must not land
   * the `stopped` flag over the setup that followed it.
   */
  let lifetime = 0;
  /**
   * This machine's peer handle at its resolved path. A landed write moves the disk
   * under every peer; the peer takes the stamp as a non-authoritative base update,
   * so its own next write carries the version its sibling left behind.
   */
  const peerSelf: PathPeer = {
    acceptPeerStamp: (stamp) => {
      if (inFlight && !inFlight.sent) {
        // Queued at the shared slot, not yet on the wire: this stamp is the disk the
        // queued request is about to save against. Take it as the base that request
        // carries — refusing it is the sibling-manufactured CONFLICT.
        base = stamp;
        inFlight.base = stamp;
        return;
      }
      document.setBase(stamp, { authoritative: false });
    },
  };
  const registerPeer = (path: string) => {
    let set = pathPeers.get(path);
    if (!set) {
      set = new Set();
      pathPeers.set(path, set);
    }
    set.add(peerSelf);
  };

  const stats: AutoSaveStats = {
    writes: 0, staleDropped: 0, followUps: 0, queued: 0,
    conflicts: 0, errors: 0, staleBases: 0,
  };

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
      // The switch is asked at the tick, not only when the timer is armed: the
      // reader can turn auto save off inside the quiet period, and a write that
      // lands after that is a write nobody asked for.
      if (!autoEnabled()) return;
      void pump();
    }, delayMs);
  };

  const start = (overwrite: boolean): Promise<boolean> => {
    // A stopped document writes nothing. `stop()` is the document going away, and
    // the only thing that re-opens it is `activate()` — a cleanup React re-ran on a
    // mount that stayed alive never gets to write for a document nobody is reading.
    if (stopped) return Promise.resolve(false);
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
    const path = env.pathKey?.() ?? null;
    if (path) registerPeer(path);
    // The base leaves with the request. A response's stamp is applied to the same
    // record it was built from, so no answer can describe a save the machine is not
    // running, and no read can describe a disk the machine has already moved past.
    inFlight = { token: write, revision, content, overwrite, base, path, sent: false };
    const flight = inFlight;
    stats.writes += 1;
    phase("saving", null);
    // A save's own milliseconds, next to the editor's: the typist's felt pause is
    // the quiet period plus this request, and the queue behind it.
    const done = perf.start("editor.save", { bytes: content.length, overwrite });
    const writeNow = () => {
      flight.sent = true;
      return env.write(flight.content, base, { overwrite })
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
    };
    // One write per file, and the file is the path, not the viewer: a sibling machine
    // writing the same path is queued behind this write, never overlapped.
    const running = path ? withPathSlot(path, writeNow) : writeNow();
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

    // The write's own answer is the newest word on the disk, and it moves the base
    // in this step. An answer with no stamp leaves the base where it is now — the
    // version this machine (or a peer of the same path, through the shared slot)
    // most recently learned the disk holds: the write succeeded, so nothing older
    // than that knowledge describes it.
    const nextBase = result.base ?? base;
    base = nextBase;
    savedRevision = Math.max(savedRevision, mine.revision);
    if (mine.path) {
      // The disk moved; every machine of this path whose base this write moved takes
      // the new version. Their own in-flight writes are serialized by the slot, so a
      // peer is never mid-write against this stamp.
      for (const other of pathPeers.get(mine.path) ?? []) {
        if (other !== peerSelf) other.acceptPeerStamp(base);
      }
    }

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
          // The follow-up is the machine writing the newer buffer by itself, so it is
          // auto save's, not a demand: with the switch off the buffer stays dirty.
          if (autoEnabled()) schedule();
        }
        return;
      }
      if (next) void start(next.overwrite).catch(() => false);
    };

    if (content !== null && (revision !== mine.revision || content !== mine.content)) {
      // The disk has what was written; the buffer is newer. Say so to the viewer
      // (it keeps the buffer and re-bases the next write) and queue the follow-up.
      env.onStaleSave(mine.content, nextBase);
      phase("dirty", null);
      afterWrite();
      return true;
    }
    if (content === null) {
      // The buffer was cleared (a reload, a revert) while the write ran. Nothing
      // to publish; the answer's stamp is still the disk's, and it was applied.
      phase("clean", null);
      afterWrite();
      return true;
    }
    settling = true;
    try {
      env.onSettled(mine.content, nextBase);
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

  const document: AutoSaveDocument = {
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
      // A stopped machine keeps the buffer it is holding (a cleanup React re-ran on a
      // live mount may be followed by `activate()`), but it arms no quiet period: the
      // write would be dropped at its own settle and the disk would carry bytes the
      // machine never learned it wrote.
      if (stopped) return;
      if (!autoEnabled()) {
        // Auto save is off: the buffer is the reader's, not the disk's. The phase
        // above already says unsaved, the tab keeps its dot, and the viewer keeps the
        // draft, so nothing is lost — and the queue behind a write in flight stays
        // empty, because that follow-up is the machine writing on its own.
        return;
      }
      if (inFlight) {
        // The follow-up is decided by the response, which knows what the disk holds.
        queued = queued ?? { overwrite: false };
        return;
      }
      if (!enabled()) return;
      schedule();
    },

    setBase(next, opts = {}) {
      const authoritative = opts.authoritative === true;
      if (!authoritative) {
        // A confirmation read, a watcher's frame: news about a disk the machine may
        // already have written again. While a write is running the answer cannot be
        // newer than the version that write is about to leave behind, so only a
        // matching version is of any use, and everything older is dropped.
        if (inFlight) {
          if (next && inFlight.base && next.version === inFlight.base.version) return;
          stats.staleBases += 1;
          env.onStaleBase?.(next, base);
          return;
        }
        if (!stampIsNotOlderThan(next, base)) {
          stats.staleBases += 1;
          env.onStaleBase?.(next, base);
          return;
        }
      }
      base = next;
    },

    base() {
      return base;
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
      const life = ++lifetime;
      unschedule();
      const pending = () => content !== null && savedRevision !== revision;
      if (opts.flush && pending()) {
        // A tab closing with edits in the buffer writes them. Each round is one
        // write: the running one, then the buffer it left behind, until the disk
        // and the buffer agree. Nothing here overlaps — the machine serializes.
        for (let round = 0; round < 8 && pending(); round += 1) {
          // The document came back to life while this flush ran (React re-ran the
          // mount's cleanup and setup, `StrictMode`): the stop is over, and the
          // writes it started are the live document's to settle.
          if (lifetime !== life) return;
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
      if (lifetime !== life) return;
      queued = null;
      // Anything still on its way is no longer this document's business.
      token += 1;
      inFlight = null;
      inFlightPromise = null;
      stopped = true;
      // A closing viewer stops taking its sibling's stamps; a later write re-registers.
      for (const set of pathPeers.values()) set.delete(peerSelf);
    },

    activate() {
      // The document is alive under this machine again. Start a new life, so a stop
      // still waiting on a write cannot land its flag over this setup, and re-arm
      // what the seed could not: `setContent` is a no-op for a buffer it already
      // holds, so the quiet period the stop cleared would never come back.
      lifetime += 1;
      stopped = false;
      if (content === null || savedRevision === revision) return;
      if (currentPhase === "conflict" || currentPhase === "error") return;
      if (inFlight) {
        queued = queued ?? { overwrite: false };
        return;
      }
      if (!enabled() || !autoEnabled()) return;
      schedule();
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
  return document;
}
