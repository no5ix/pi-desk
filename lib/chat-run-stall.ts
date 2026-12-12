// The phase vocabulary is the shared, environment-free module (lib/agent-run-states.ts); the
// liveness report is a type, so this file stays out of the client bundle's server code.
import { isAgentRunPhase, type AgentRunPhase } from "./agent-run-states";
import type { AgentRunLiveness } from "./agent-run-liveness";

/**
 * The stall the window shows, in the client's own coordinates.
 *
 * The server owns the clock (lib/agent-run-liveness.ts) and a notice is an `agent_stalled`
 * frame carrying how long the run had said nothing **at the moment it was sent**. Painting
 * that number and stopping is a fixed accusation, in two directions: the silence keeps
 * growing while the number sits where it was said, and a run continued by a steer, a drained
 * queued prompt, an auto-retry or a subagent report emits no second `agent_start` — so the
 * reader of a turn that started seconds ago can be shown a five-minute wait from a silence
 * they had already left behind ("no progress for 5min 9s" above a live turn).
 *
 * The shape that keeps both honest is a **start**, not a length: `sinceAt` is the instant the
 * silence began on this device's clock, so a label counts from it, and the mirror is dropped
 * by the first event that says the run moved. The frame's length is kept as a floor —
 * `stallDurationMs` never reads smaller than what was announced — so a label never walks a
 * number backwards.
 */
export interface AgentRunStall {
  /**
   * The phase the server says the run is busy with, or `"unknown"` for a value this build
   * does not know — a frame from a newer server. The words then fall back to the bare clock
   * ("no progress for…"), because naming the model, the MCP connect or the admission is a
   * claim about what is silent, and an invented claim is worse than a number.
   */
  phase: AgentRunPhase | "unknown";
  /** The silence this mirror names, as of `at`. */
  noProgressMs: number;
  /** When that silence began, on this device's clock: the instant a ticking label counts from. */
  sinceAt: number;
  /** When this mirror was taken, on this device's clock. */
  at: number;
  /**
   * A shell command is running that no timeout will ever reach, so the silence has no
   * bound. The status line says that, not the generic sentence: "no progress" alone does not
   * tell the reader that waiting longer changes nothing and that Stop is the only end.
   */
  unboundedCommand?: boolean;
}

/** The `agent_stalled` frame, as far as the page reads it. */
export interface AgentStalledFrame {
  /** Named so the frame keeps a shape in common with an event, whose every field the SDK
   *  types its own way; the reader only ever asks for the four below. */
  type?: string;
  phase?: unknown;
  noProgressMs?: unknown;
  reason?: unknown;
  unboundedCommand?: unknown;
}

/** The mirror of one `agent_stalled` frame, at `now` (this device's clock). */
export function runStallFromNotice(event: AgentStalledFrame, now: number): AgentRunStall {
  const noProgressMs = typeof event.noProgressMs === "number" && event.noProgressMs > 0 ? event.noProgressMs : 0;
  return {
    phase: isAgentRunPhase(event.phase) ? event.phase : "unknown",
    noProgressMs,
    // The frame's own `at` is the server's clock and this page's clock is a different one;
    // the length is a duration, so the start is placed by subtraction, on this device.
    sinceAt: now - noProgressMs,
    at: now,
    unboundedCommand: event.reason === "unbounded_command" || event.unboundedCommand === true,
  };
}

/**
 * The mirror of a state read's liveness, or `null` when the read says there is nothing stuck.
 *
 * `stalledMs` is the silence the notice currently in force reported, and the server drops it
 * the moment the run moves — so `null` here is the whole clear path for a page that learns
 * about a run by reading it (`get_state`, a reconnect, a reconciliation) instead of by
 * catching the frame. The number shown is `noProgressMs` when the server has it: that is the
 * silence **now**, where the notice's is the silence at the moment it was sent.
 */
export function runStallFromLiveness(
  liveness: AgentRunLiveness | null | undefined,
  now: number,
): AgentRunStall | null {
  if (!liveness || liveness.phase === "idle" || liveness.stalledMs <= 0) return null;
  const noProgressMs = Math.max(liveness.stalledMs, liveness.noProgressMs);
  return {
    phase: liveness.phase,
    noProgressMs,
    sinceAt: now - noProgressMs,
    at: now,
    unboundedCommand: liveness.unboundedCommand === true,
  };
}

/**
 * The number a label prints after `elapsedMs` of further silence.
 *
 * `null` is the first render of a ticking label — the hook that measures the silence has not
 * run on the server, and a label that printed a number there would not match the HTML.
 * The announced length is the floor: a mirror taken from a state read seconds after a frame
 * never prints a smaller sentence than the one the user was just told, and never walks a
 * number backwards between two ticks.
 */
export function stalledForMs(stall: AgentRunStall, elapsedMs: number | null): number {
  return elapsedMs === null ? stall.noProgressMs : Math.max(stall.noProgressMs, Math.max(0, elapsedMs));
}

/** Whether two mirrors are the same news, so a per-second tick costs no re-render. */
export function isSameRunStall(
  previous: AgentRunStall | null,
  next: AgentRunStall | null,
): boolean {
  if (previous === next) return true;
  if (previous === null || next === null) return false;
  return previous.phase === next.phase
    && previous.noProgressMs === next.noProgressMs
    && previous.sinceAt === next.sinceAt
    && previous.unboundedCommand === next.unboundedCommand;
}
