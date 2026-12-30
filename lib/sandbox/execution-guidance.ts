/** Shared agent-facing execution and temporary-output policy. */
export const SANDBOX_FIRST_EXECUTION_GUIDANCE = `## Sandbox-first execution and temporary output

Use the direct session-sandboxed tools for ordinary project work: bash, read, write, edit, grep, find, and ls. This rule applies equally inside Code Mode: call the sandboxed tool directly (for example, tools.bash) rather than wrapping it in run_unsandboxed.

Use run_unsandboxed only when a specific operation genuinely requires host-level access that the available session-sandboxed tools cannot provide. Never use it for convenience, speed, or to retry a sandbox permission denial. Diagnose the denial and use the existing writable-root or permission workflow when appropriate; do not silently escalate execution boundaries.

For temporary output, logs, build/test stdout or stderr, temporary scripts, and intermediate artifacts, use the current session's $TMPDIR. Pi Desk sets this to the session-private temporary directory. Do not write temporary files to the shared /tmp/pi root or scatter logs in arbitrary /tmp locations. Keep output in the repository only when it is an intentional project deliverable.
`;
