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
are delegated through the Pi Desk host bridge. Other Context Mode maintenance
and diagnostic process calls retain their upstream execution behavior.

The bridge preserves Context Mode's argv, cwd, environment, timeout, output
limit, and cancellation contract. It runs ordinary commands inside the owning
session executor and routes operations requiring Sentinel approval through the
trusted host-approved Bash launcher. No global child_process monkey-patching is
used.

The upstream license is included in `LICENSE`.
