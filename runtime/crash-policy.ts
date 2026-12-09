/**
 * What ends the Pi SDK runtime process, and what is only news.
 *
 * This process owns every `AgentSession`, every running tool call and every MCP child, so a crash
 * is not a local event: it ends the runs, leaves the state record un-closed (which the next boot
 * reports as interrupted), and takes the detached `next dev` down with it through the parent-death
 * watch (`bin/parent-death-watch.js`). The measured shape of that outage:
 *
 *   [runtime] FATAL Error: read ECONNRESET
 *       at TCP.onStreamRead (node:internal/stream_base_commons:221:20)
 *   [pi-web] the Pi SDK runtime (pid 21016) is gone; stopping the Next.js server it started.
 *
 * One TCP peer - a browser tab, a phone on a tailnet, a Next.js dev-server websocket - reset its
 * connection, an `error` event landed on a socket nobody was listening to, and the whole daemon
 * died of it. A peer hanging up says nothing about the health of the sessions this process serves,
 * and it is the most ordinary network event there is. `unhandledRejection` is already treated this
 * way ("a rejection is news, not a reason to end the agents that are running"); a socket reset is
 * the same kind of fact arriving through a different door, in the one door Node treats as fatal.
 *
 * The rule is deliberately narrow, and it is **not** a general "ignore errors" valve:
 *
 *   - Only a connection-level fault whose code is one of `TRANSIENT_TRANSPORT_CODES` - a peer
 *     reset, a broken pipe, a socket destroyed under a write - is tolerated.
 *   - A `code`-less error is tolerated only when its message is Node's own socket-read/write
 *     signature (`read ECONNRESET`, `write EPIPE`), the case a wrapper produces when it rebuilds
 *     the error and drops the code.
 *   - Everything else - a `TypeError`, an assertion, a `Cannot find module`, a handler that threw
 *     - stays fatal, exits 1, and writes the crash log, because a real bug in this process *is*
 *     the reason to stop and let the supervisor restart it.
 *
 * Tolerating the fault is not ignoring it. Every occurrence is counted, the gate's lines go to the
 * runtime's own log (`PI_RUNTIME_LOG`), and the log is rate-limited so a reset storm on a
 * reconnecting HMR socket cannot bury the log: the line names how many faults were suppressed.
 * A tolerated fault is also the evidence that a socket in this process has no owner - the real
 * fix belongs at the socket (`runtime/gateway.ts` guards its own pair), and the count going up
 * names which one.
 */

/**
 * Connection-level fault codes: a peer hung up, the kernel aborted the connection, or the socket
 * was destroyed while this process was writing to it. `errno` for `ECONNRESET` is -104, for
 * `EPIPE` -32; the code is the stable half, so the code is what is compared.
 */
export const TRANSIENT_TRANSPORT_CODES: readonly string[] = [
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ENOTSOCK",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_DISCONNECTED",
  "ERR_STREAM_PREMATURE_CLOSE",
];

/**
 * Node's own socket read/write signatures, for a transport fault that arrives without a `code`
 * (a wrapper that rebuilt the error). Anchored and specific on purpose: `socket hang up` is
 * undici's message for a reset keep-alive socket, which is a peer hanging up too.
 */
const TRANSPORT_FAULT_MESSAGES = /^(read|write) (ECONNRESET|EPIPE|ECONNABORTED|ENOTSOCK)$|^socket hang up$/;

export interface TransportFault {
  /** The fault's code, as Node names it (`ECONNRESET`), or the matched message when there is no code. */
  code: string;
  /** The syscall that failed, when Node reported one (`read`, `write`, `connect`, `accept`). */
  syscall: string | null;
  /** The error's own message. */
  message: string;
}

/** The connection-level fault this error reports, or null when it is not one. */
export function transportFault(error: unknown): TransportFault | null {
  if (error === null || typeof error !== "object") return null;
  const candidate = error as { code?: unknown; syscall?: unknown; message?: unknown; errno?: unknown };
  const message = typeof candidate.message === "string" ? candidate.message : "";
  const code = typeof candidate.code === "string" ? candidate.code : null;
  if (code && TRANSIENT_TRANSPORT_CODES.includes(code)) {
    return { code, syscall: typeof candidate.syscall === "string" ? candidate.syscall : null, message };
  }
  if (!code && TRANSPORT_FAULT_MESSAGES.test(message)) {
    // Only the bare Node signature. A message that merely *contains* "ECONNRESET" - an MCP
    // server's own failure text, a fetch wrapper's sentence - is not this process's transport.
    return { code: message, syscall: typeof candidate.syscall === "string" ? candidate.syscall : null, message };
  }
  return null;
}

/** Is this error a peer hanging up, rather than a bug in this process? */
export function isTransientTransportError(error: unknown): boolean {
  return transportFault(error) !== null;
}

export interface TransportFaultGateOptions {
  /** Where the gate's lines go - the runtime's own log. */
  log: (line: string) => void;
  /** Minimum spacing between the gate's lines, so a reset storm cannot bury the runtime log. */
  logIntervalMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
}

export interface TransportFaultVerdict {
  /** True when the fault is a peer hanging up and the process must keep running. */
  tolerated: boolean;
  /** Total tolerated faults observed by this gate, including the suppressed ones. */
  toleratedTotal: number;
  /** Occurrences folded into the last line (or waiting for the next one). */
  suppressed: number;
  /** The fault's code, when the error was a transport fault. */
  code: string | null;
}

export interface CrashGuardOptions {
  /** The runtime's own log (`[runtime] …`, and its `PI_RUNTIME_LOG` file). */
  log: (line: string) => void;
  /** Persist the crash report - the evidence the next boot reports as interrupted. */
  writeCrashReport?: (error: unknown) => void;
  /** End the process. Defaults to `process.exit`. */
  exit?: (code: number) => void;
  /** Minimum spacing between the gate's tolerated-fault lines. */
  logIntervalMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
}

/**
 * The runtime process's crash guards, installed once at boot.
 *
 * Two listeners, one policy:
 *
 *   - `uncaughtException`: a transient transport fault is logged and the process keeps serving;
 *     anything else is fatal - the stack is logged, the crash report is written, exit 1.
 *   - `unhandledRejection`: always news. pi's SDK, the MCP clients and the extensions all have
 *     promises that can reject late, and a rejection never ends the agents that are running.
 *
 * Every side effect is a seam (`log`, `writeCrashReport`, `exit`) so the policy - which is the part
 * with the outage behind it - is testable without ending a process.
 */
export function installRuntimeCrashGuards(options: CrashGuardOptions): {
  toleratedTotal: () => number;
  /** The installed `uncaughtException` handler, returned so the policy is testable directly. */
  uncaughtException: (error: unknown) => void;
  /** The installed `unhandledRejection` handler, same reason. */
  unhandledRejection: (reason: unknown) => void;
} {
  const exit = options.exit ?? ((code: number) => { process.exit(code); });
  const gate = createTransportFaultGate({ log: options.log, now: options.now, logIntervalMs: options.logIntervalMs });

  const uncaughtException = (error: unknown): void => {
    if (gate.observe(error).tolerated) return;
    // A crash ends the runs this process owns; the state record is left open so the next runtime
    // reports them as interrupted. Exiting is the only honest continuation, and the supervisor
    // restarts a crashed runtime under a bounded policy.
    const stack = error instanceof Error ? (error.stack ?? error.message) : String(error);
    options.log(`FATAL ${stack}`);
    try {
      options.writeCrashReport?.(error);
    } catch {
      // The log line is enough; a crash report is a convenience.
    }
    exit(1);
  };

  const unhandledRejection = (reason: unknown): void => {
    // pi's SDK, the MCP clients and the extensions all have promises that can reject late. A
    // rejection is news, not a reason to end the agents that are running.
    options.log(`unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  };

  process.on("uncaughtException", uncaughtException);
  process.on("unhandledRejection", unhandledRejection);

  return { toleratedTotal: gate.toleratedTotal, uncaughtException, unhandledRejection };
}

/**
 * The runtime process's transport-fault gate: one `observe(error)` per `uncaughtException`.
 *
 * A transient transport fault is logged (rate-limited, with the suppressed count) and answered with
 * `tolerated: true`. Anything else is answered with `tolerated: false` and the caller keeps its
 * fatal path. The gate never throws and never exits - the process policy lives in
 * `installRuntimeCrashGuards`.
 */
export function createTransportFaultGate(options: TransportFaultGateOptions): {
  observe: (error: unknown) => TransportFaultVerdict;
  toleratedTotal: () => number;
} {
  const logIntervalMs = options.logIntervalMs ?? 15_000;
  const now = options.now ?? (() => Date.now());
  let toleratedTotal = 0;
  let suppressed = 0;
  let lastLineAt: number | null = null;
  let windowCode: string | null = null;

  return {
    observe(error: unknown): TransportFaultVerdict {
      const fault = transportFault(error);
      if (!fault) {
        return { tolerated: false, toleratedTotal, suppressed, code: null };
      }
      toleratedTotal += 1;
      const at = now();
      const inStorm = lastLineAt !== null && at - lastLineAt < logIntervalMs && windowCode === fault.code;
      if (inStorm) {
        suppressed += 1;
      } else {
        const syscall = fault.syscall ? ` syscall=${fault.syscall}` : "";
        const folded = suppressed > 0 ? ` (+${String(suppressed)} more in the last window)` : "";
        options.log(
          `transport reset tolerated: ${fault.code}${syscall} - ${fault.message}. `
          + `A peer hung up; the sessions this process serves are untouched (tolerated ${String(toleratedTotal)} total${folded}). `
          + "The runtime keeps running.",
        );
        lastLineAt = at;
        windowCode = fault.code;
        suppressed = 0;
      }
      return { tolerated: true, toleratedTotal, suppressed, code: fault.code };
    },
    toleratedTotal(): number {
      return toleratedTotal;
    },
  };
}
