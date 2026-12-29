# Pi Desk-managed Context Mode

This package vendors the upstream Context Mode Pi extension bundle from
[mksglu/context-mode](https://github.com/mksglu/context-mode).

- Upstream version: `2.2.25`
- Upstream Node.js requirement: `>=24.15.0`
- Upstream commit: `425b3c7c66605b4b7e894ceac1ba4011dc15782c`
- Upstream bundle: `plugins/claude-code/pi/index.js`
- Local entrypoint: `dist/extensions/context-mode.js`

Pi Desk loads this package as a managed extension inside the per-session plugin
worker. The bundle has a narrow integration patch: only `ctx_execute` and
`ctx_batch` process calls explicitly marked by the Context Mode tool handlers
are delegated through the session's registered `ctx_execute` runtime API using the same
generic `runtime.api.call` gateway used by other worker-to-host integrations. Other Context Mode
maintenance and diagnostic process calls retain their upstream execution behavior.

The API preserves Context Mode's argv, cwd, environment, timeout, output
limit, and cancellation behavior. The parent revalidates the owning session and approved roots
after Sentinel review. The result is handed back through a session-private temporary file, avoiding
large RPC response frames. The existing Pi Desk Bash relay combines stdout and
stderr into one output stream, so the bridged result follows that same relay
behavior rather than exposing separate streams. Ordinary commands
run inside the owning session executor; operations requiring Sentinel approval
use the trusted host-approved Bash launcher. No global child_process
monkey-patching is used.

The upstream license is included in `LICENSE`.
