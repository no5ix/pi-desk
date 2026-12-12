"use client";

import { useElapsedSince } from "@/hooks/useElapsedSince";
import type { AgentPhase } from "@/hooks/useAgentSession";
import { stalledForMs, type AgentRunStall } from "@/lib/chat-run-stall";
import { phaseLabel } from "@/lib/chat-phase-label";
import type { Translate } from "@/lib/i18n/types";

/**
 * The chat column's one working line, with a stall's clock read when the line is painted.
 *
 * The interval lives here, in the leaf that prints the number, and never in the chat column:
 * a per-second tick that re-rendered `ChatWindow` would re-render the transcript with it —
 * the same rule the header's clock follows (`TopbarElapsed`).
 *
 * What the tick is for is the point. A stall notice says how long the run had said nothing
 * **when the notice was sent**; painting that frozen number turns a five-minute silence into
 * a permanent sentence, repeated second after second about a wait that ended the moment the
 * run answered. The label counts from the silence's own start (`stall.sinceAt`), so the
 * number is the silence that is happening, and the mirror it counts from is dropped by the
 * first event that says the run moved — which leaves a live turn with no old number at all.
 */
export function WorkingPhaseLabel({
  phase,
  isCompacting,
  queuedCount = 0,
  stall,
  t,
}: {
  phase: AgentPhase;
  isCompacting?: boolean;
  queuedCount?: number;
  stall?: AgentRunStall | null;
  t: Translate;
}) {
  const silenceMs = useElapsedSince(stall ? stall.sinceAt : null);
  const shown: AgentRunStall | null = stall
    ? { ...stall, noProgressMs: stalledForMs(stall, silenceMs) }
    : null;
  return <>{phaseLabel(phase, t, isCompacting, queuedCount, shown)}</>;
}
