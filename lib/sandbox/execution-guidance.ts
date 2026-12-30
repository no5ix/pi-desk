/** Shared agent-facing execution and temporary-output policy. */
export const SANDBOX_FIRST_EXECUTION_GUIDANCE = `## Tool execution boundary and temporary output

Use a tool directly only when its direct implementation is session-sandboxed; ordinary direct tool calls must remain inside the owning session's Seatbelt boundary. This also applies inside Code Mode: call the sandboxed tool directly (for example, tools.bash, tools.read, or tools.write), rather than wrapping it in run_unsandboxed. Do not call a gateway-only API directly.

Use run_unsandboxed only when deliberately invoking a registered API in the parent runtime because a specific operation genuinely requires host-level access unavailable through the session sandbox. Every API invoked through this gateway runs outside the session Seatbelt boundary, even when it has the same name as a direct tool. Never use the gateway for convenience, speed, or to retry a sandbox permission denial. Resolve denials through the existing writable-root or permission workflow; do not silently escalate execution boundaries.

Write temporary files, logs, captured stdout/stderr, temporary scripts, and intermediate artifacts to the current session's $TMPDIR from a sandboxed process. Pi Desk sets this to a session-private directory under /tmp/pi/sessions/. Do not use the shared /tmp/pi root or arbitrary /tmp locations. Write to the repository only when the output is an intentional project deliverable.
`;
