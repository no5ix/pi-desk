# Sentinel: Bash permission authorization

A worker inside its per-session sandbox may need access outside the workspace.
The worker never escalates itself. The runtime classifies the command **before**
execution (`lib/sandbox/sentinel-classifier.mjs`): workspace-local commands stay
in the sandbox executor; anything reaching outside the workspace, dynamic, or
unparseable is routed to the worker's persistent **Sentinel**.

Sentinel (`internalRole: "sentinel"`, `lib/sentinel.ts`, `lib/sentinel-run.ts`,
`lib/sentinel-prompt.ts`) has only read-only tools (`read`/`grep`/`find`/`ls`)
and its own strict sandbox executor — no `bash`, no writes, no way to authorize
itself. It returns a strict `{decision: "approve"|"deny", reason}` JSON object
(`lib/sentinel-decision.ts`); prose, malformed, or missing decisions deny.
One Sentinel session per worker, persisted in `<agentDir>/pi-web/sentinels.json`
(`lib/sentinel-store.ts`), nested under the worker in the sidebar with its last
decision as status. Evaluations serialize per worker; timeouts and cancellations
fail closed; the runtime tracks the wait in `sentinel_wait` (not stall-eligible,
`lib/agent-run-liveness.ts`), so the supervisor never recovers a worker that is
genuinely waiting. `mcp_wait` stall detection is unchanged.

On approval, trusted runtime code mints a signed authorization
(`lib/sandbox/sentinel-authorization.mjs`, HMAC keyed by the child-launcher
token, bound to request/session/command+cwd+env digest and a short expiry).
The trusted child launcher (`bin/child-launcher.mjs`, `approved-bash`) verifies
and atomically consumes it before spawning the shell without Seatbelt — one
invocation only. Denials never spawn anything; there is no sandboxed-retry
path. The runtime process and MCP servers remain unsandboxed and unchanged.

Timeout: `PI_WEB_SENTINEL_TIMEOUT_MS` (default 120 s).
