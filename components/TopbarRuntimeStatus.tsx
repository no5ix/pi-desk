"use client";

// The runtime connection, in the title row.
//
// The chip is silent while the connection is good (`connected`), because the app is working and a
// control that says "working" on every page is noise. It appears for the states that change what
// the user can do, and its title says what happens to the agent:
//
//   - **reconnecting / disconnected**: the web process lost the runtime. The sessions, the running
//     tool calls and the MCP children are alive in the other process, and the app is re-reading
//     their state. Nothing here says "the agent failed", because it did not.
//   - **not running**: nothing is running. The title names the command that starts it.
//   - **protocol mismatch**: the runtime and the web build are from different builds; the title says
//     so, because a session that cannot be created looks like a broken app.
//
// It is a status region (`role="status"`, polite) - the state changes on its own, and a screen
// reader should hear it once, not as an alert.

import { runtimeStatusLabel, runtimeStatusDetail, useRuntimeStatus, type RuntimeStatusView } from "@/hooks/useRuntimeStatus";

function titleOf(status: RuntimeStatusView): string {
  const label = runtimeStatusLabel(status);
  const detail = runtimeStatusDetail(status);
  const who = status.pid ? ` · pid ${String(status.pid)} · ${status.transport ?? "local"}` : "";
  const error = status.lastError && status.state !== "unavailable" ? `\n${status.lastError}` : "";
  return `${label}${who}\n${detail}${error}`;
}

export function TopbarRuntimeStatus() {
  const status = useRuntimeStatus();
  const label = runtimeStatusLabel(status);
  if (!status || label === "") return null;
  return (
    <span
      className={["app-topbar-subagents", "runtime-chip", `is-${status.state}`].join(" ")}
      data-runtime-chip=""
      data-state={status.state}
      role="status"
      aria-live="polite"
      title={titleOf(status)}
    >
      <span className="runtime-chip-mark" aria-hidden="true" />
      <span className="runtime-chip-label">{label}</span>
    </span>
  );
}
