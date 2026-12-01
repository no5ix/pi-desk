"use client";

// The web process's view of its connection to the Pi SDK runtime.
//
// The sessions, the running tool calls and the MCP children live in another process, so the page
// needs one word for "the process that holds my agent is not answering right now" - and that word
// is not "the agent failed". `useAgentSession` keeps its own session state; this is the layer
// under it: the connection.
//
// The frames arrive on the app's one shared app-wide stream (`lib/app-events/bus.ts`), because a
// browser gives a page about six connections and this one is opened by every tab. The bus replays
// the last frame to a late subscriber, so a component that mounts after the state changed is not
// left showing a stale word.

import { useEffect, useState } from "react";
import { subscribeAppEvent } from "@/lib/app-events/bus";

/** The connection states, in the words the UI uses. Mirrors `RuntimeConnectionState` on the server. */
export type RuntimeConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "unavailable"
  | "incompatible";

export interface RuntimeStatusView {
  state: RuntimeConnectionState;
  runtimeId: string | null;
  pid: number | null;
  protocol: number | null;
  transport: string | null;
  seq: number;
  reconnects: number;
  lastError: string | null;
  connectedAt: number | null;
  /** The runtime's own counters, carried with the status. */
  sessions?: { total: number; alive: number; running: number; awaitingInput: number };
  toolCalls?: number;
  mcpProcesses?: number;
  health?: string;
}

export function useRuntimeStatus(): RuntimeStatusView | null {
  const [status, setStatus] = useState<RuntimeStatusView | null>(null);
  useEffect(() => subscribeAppEvent("runtime", {
    onEvent: (frame) => {
      if (frame.type !== "runtime") return;
      setStatus({
        state: (frame.state as RuntimeConnectionState) ?? "idle",
        runtimeId: (frame.runtimeId as string | null) ?? null,
        pid: (frame.pid as number | null) ?? null,
        protocol: (frame.protocol as number | null) ?? null,
        transport: (frame.transport as string | null) ?? null,
        seq: (frame.seq as number) ?? 0,
        reconnects: (frame.reconnects as number) ?? 0,
        lastError: (frame.lastError as string | null) ?? null,
        connectedAt: (frame.connectedAt as number | null) ?? null,
        sessions: frame.runtime ? (frame.runtime as { sessions?: RuntimeStatusView["sessions"] }).sessions : undefined,
        toolCalls: frame.runtime ? (frame.runtime as { toolCalls?: number }).toolCalls : undefined,
        mcpProcesses: frame.runtime ? (frame.runtime as { mcpProcesses?: number }).mcpProcesses : undefined,
        health: frame.runtime ? (frame.runtime as { health?: string }).health : undefined,
      });
    },
  }), []);
  return status;
}

/** A short, honest label for a connection state; empty for the state nothing needs to say. */
export function runtimeStatusLabel(status: RuntimeStatusView | null): string {
  if (!status) return "";
  switch (status.state) {
    case "connected":
    case "idle":
      return "";
    case "connecting":
      return "connecting to the runtime";
    case "reconnecting":
      return "reconnecting to the runtime";
    case "disconnected":
      return "runtime connection lost";
    case "unavailable":
      return "runtime not running";
    case "incompatible":
      return "runtime protocol mismatch";
    default:
      return "";
  }
}

/**
 * The sentence a page shows for a runtime that is not answering.
 *
 * "Reconnecting" says the agent is still running (the tool call did not stop because a web process
 * restarted). "Not running" says nothing is, and names the fix. Those two are the difference
 * between a user pressing Ctrl-C once and rebuilding the session by hand.
 */
export function runtimeStatusDetail(status: RuntimeStatusView | null): string {
  if (!status) return "";
  switch (status.state) {
    case "reconnecting":
    case "disconnected":
      return "The sessions keep running in the Pi SDK runtime. The web process is reconnecting to it.";
    case "unavailable":
      return "The Pi SDK runtime is not running. Start it with `npm run dev`, or `npm run dev:runtime` on its own.";
    case "incompatible":
      return "The running Pi SDK runtime speaks a protocol this web build does not. Start the web and the runtime from the same build.";
    case "connecting":
      return "Starting the web process' connection to the Pi SDK runtime.";
    default:
      return status.lastError ?? "";
  }
}
