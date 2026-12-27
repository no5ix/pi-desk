# Hybrid sandboxed plugin execution

Every plugin in Settings → Plugins has a **Sandboxed** switch (independent of
Enabled). Sandboxed plugins execute in one dedicated worker process per
session, under the session's macOS Seatbelt profile; non-sandboxed plugins
load in the main Pi runtime as before.

## Configuration

`pi-desk-conf.json` (canonical, atomic `updatePiDeskConfigSync`):

```json
{ "version": 1, "plugins": { "sandboxed": { "pkg:global:npm:context-mode": true } } }
```

Identity scheme (`lib/plugin-sandbox.mjs`): `pkg:<global|project>:<source>`
for settings package entries (scope is part of the identity), and
`file:<global|project>:<relative path>` for standalone/auto-discovered
extension files. Missing entries default to **ON** (secure default); only an
explicit `false` opts a plugin into runtime execution. The API rejects
malformed or unknown identities.

## Partition before load

Extension factories run during `loadExtensionsCached`; `extensionsOverride`
runs after loading, so post-load filtering cannot isolate code. Partitioning
happens through a `SettingsManager` view (`lib/sandbox/partitioned-settings.mjs`)
that overrides `getGlobalSettings()`/`getProjectSettings()` to drop (runtime
view) or keep-only (worker view) sandboxed packages/extensions, and
force-excludes auto-discovered files with `-<path>` overrides. SettingsManager
writes go through the storage backend directly, so settings.json is never
mutated. This view is used by session creation (`lib/rpc-manager.ts`),
ModelRuntime provider discovery (`lib/model-runtime.ts`, partitioned inside
`buildProjectModelRuntime` as well as at the shared runtime, so no caller can
leak sandboxed code), and subagents
(`lib/subagent-runtime.ts`, where sandboxed plugins are withheld — children
get no worker).

## Worker

`bin/extension-worker.mjs`, launched by the trusted child launcher
(`extension-worker` op in `bin/child-launcher.mjs`) under a Seatbelt profile
built from the same session security context as the session executor, plus a
writable per-session plugin state dir. The executor was **not** reused: it is
a capability-bound fs/shell protocol and plugin code must never reach its
internals. The worker shares the launcher, profile builder, session identity
and fd-3 bootstrap (token + config, unlinked after spawn) instead. IPC is
NDJSON over a private unix socket, versioned (`lib/sandbox/extension-worker-protocol.mjs`),
authenticated with a per-launch token, session/generation bound, with request
correlation, cancellation, timeouts, duplicate-id rejection and size limits.
The runtime registers proxy `customTools` (`lib/extension-worker.ts`); the
worker executes the real handlers, `session_start`, `tool_call` (blockable),
`tool_result` and `session_shutdown` handlers. Worker failure fails closed:
the session refuses to start rather than loading sandboxed code in the runtime.
No worker starts when a session has no sandboxed plugins. Chat workspaces
withhold sandboxed plugins (no worker there); non-darwin platforms fail
closed.

## Supported / unsupported extension APIs

Supported: tools (metadata + handler execution), `session_start`,
`session_shutdown`, `tool_call`, `tool_result`. Unsupported (reported in
worker diagnostics, never fallen back to runtime): commands, shortcuts,
custom UI, model-provider registration, MCP registration, other lifecycle
hooks (`before_agent_start`, `context`, compaction, `agent_end`, …), tool
renderers.

## Target plugin audit (installed versions, inspected 2026-12)

- **context-mode** (`npm:context-mode`): tools `ctx_execute`, `ctx_batch`,
  `ctx_index`, `ctx_search`, `ctx_resume`, `ctx_stats`, `ctx_doctor`,
  `ctx_upgrade`, `ctx_purge`; spawns child processes; no provider/command
  registration. `session_compact`/`before_agent_start` hooks are unsupported
  in the worker (reported); compaction continuity via its own store is
  affected only through those hooks. Shell work runs in the worker and
  inherits Seatbelt.
- **@ff-labs/pi-fff**: tools registered dynamically (fff search tools) with
  custom renderers (proxy uses default rendering); native bindings load in
  the worker; hooks `session_start`/`session_shutdown` supported;
  `before_agent_start` unsupported. Frecency/history writes go to the worker's
  permitted roots only.
- **pi-web-access**: web search/fetch tools; spawns `gh` and other helpers
  (inherit Seatbelt); `registerCommand` present (unsupported, reported);
  hooks `session_start`/`session_shutdown`/`tool_call` supported.
- **pi-lsp-extension** (git): tools `lsp`, `debug`, `ast-grep`; language
  servers/formatters/debugger subprocesses inherit Seatbelt. Debugger
  features that need host access beyond the session profile are denied by
  the OS profile, not by pi-desk code.

## Diagnostics

`GET /api/agent/[id]/extension-worker` (runtime method
`extensionWorker.diagnostics`) reports pid, generation, state, loaded
plugins, unsupported capabilities, diagnostics and restart count — never
tokens or socket paths. Worker shutdown kills its process group, so plugin
children never outlive the worker.

## Performance

Zero sandboxed plugins: no worker, no extra process. One worker per session
with sandboxed plugins, shared by all of them; worker loads no model
runtime. Measured in `lib/sandbox/extension-worker.test.mjs` (proof only);
startup/memory numbers should be re-measured on a live runtime before
claiming overhead bounds.
