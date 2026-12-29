# Per-session plugin worker

## Execution boundary

The legacy third-party per-plugin Seatbelt worker is currently **disabled** by
`PLUGIN_SANDBOX_SETTINGS_ENABLED = false`. All enabled third-party extensions are therefore
loaded in the main runtime and shared ModelRuntime through the unsandboxed extension path.
The Plugins panel hides the per-plugin **Sandboxed** controls, and the API rejects legacy
sandbox-toggle actions while the gate is off.

The worker implementation (including the separately managed Context Mode worker path when Sentinel is active), per-plugin preference keys in `pi-desk-conf.json`, and UI/API
handlers are intentionally retained. Setting the central feature gate to `true` restores the
legacy split-loading behavior: extensions with sandboxing enabled run in their per-session
Seatbelt worker, while explicit opt-outs load in the main runtime. Saved preferences are not
rewritten when the feature is disabled; they are simply ignored.

The main session ResourceLoader uses `noExtensions: true`. It receives the paths classified
as unsandboxed through `additionalExtensionPaths`; the shared ModelRuntime follows the same
rule. With the feature gate off, that means all enabled extension paths are passed to the
runtime. When the gate is re-enabled, only explicitly unsandboxed paths are passed there and
the worker receives the sandboxed paths resolved by `DefaultPackageManager`.

Each Pi session has its own plugin worker. In strict Permissions mode, it reuses that session's
existing executor. When the general Permissions mode is off, pi-desk registers a strict
per-session executor specifically for sandboxed plugins. Plugin code, native modules, and
child processes therefore inherit the executor's Seatbelt profile. The runtime refuses to
start the session if the trusted launcher or worker cannot be established; there is no
unsandboxed fallback.

The worker loads only explicit paths through the SDK's internal `loadExtensions` loader
(resolved relative to the installed SDK entry point). It does not use automatic extension
discovery, which would accidentally import an extension whose setting opted out. The
runtime receives serializable tool and command metadata plus authenticated IPC proxies.
Lifecycle hooks are forwarded only for events the worker's extensions actually subscribe to.
After each lifecycle hook, the worker re-reads its live tool, command, and shortcut registries
and sends a metadata update only when registrations changed. This supports extensions such as
Context Mode whose MCP bridge starts during `session_start` and registers agent-facing tools
only after asynchronous startup completes. The parent registers those tools before the next
model request; execution remains in the same per-session worker. Tool cancellation and partial
updates use the existing executor RPC connection.

## Dormant worker capability boundary (when the feature gate is enabled)

- Extension tools, slash commands, keyboard shortcuts, standard lifecycle hooks, and event-bus subscriptions
  execute in the worker. Tool calls can invoke other tools registered in the same worker, and the host bridge
  supports nested calls to the session executor's built-in filesystem tools. Notifications, status changes, text widgets,
  messages, active-tool updates, and select/confirm/input/editor prompts are relayed to the parent UI/runtime.
- Provider/native-provider/virtual-model registrations fail closed because a provider bridge
  is not implemented. With the feature gate enabled, such an extension must opt out of worker
  sandboxing to register a model provider in the main runtime; with the gate disabled, it already
  loads in the main runtime.
- MCP server registration fails closed until an MCP capability bridge exists.
- Custom TUI components (ui.custom, custom editor rendering, direct autocomplete-provider registration,
  widget factories, custom renderers), CLI flags, and custom pi.events messages between sandboxed and
  unsandboxed extension hosts are not bridged. Sandboxed extensions in the same session share their
  worker-local event bus. The pi-fff-compatible editor adapter extracts and proxies its @ file
  autocomplete provider without moving editor rendering into the worker. Simple UI prompts, keyboard
  shortcuts, model generation through the trusted parent registry, and generic runtime API calls are
  bridged. The agent uses the same parent-session `run_unsandboxed` tool while its plugin tools execute
  in the worker; worker-originated API calls are restricted to explicitly worker-callable APIs
  (an API owner must set `__piDeskWorkerCallable: true` on its registered definition to opt in).
  Owner-internal APIs require a distinct internal authorization token, and the Context Mode process
  API additionally checks the originating worker tool and extension path. Nested calls cannot
  borrow another extension's runtime API authority. Host bash/write/edit and other gateway-only APIs
  are not implicitly granted to worker code. The gateway never exposes
  worker-owned tools. Runtime API registrations are reconciled on ResourceLoader reload, so a
  removed or disabled runtime extension cannot leave a stale executable API behind. Model
  credentials never cross into the worker.
- The worker runs with a scratch HOME and a minimal environment; the real PI_CODING_AGENT_DIR
  and user environment variables are not inherited. Plugins that require user-level agent
  configuration or environment variables should be configured in project scope where possible,
  or, when the feature gate is enabled, configured as unsandboxed.
- Seatbelt constrains filesystem and process access; it does not act as a network firewall.
  Sandboxed plugins may still make network requests.
- The executor reuses the session's current Seatbelt policy. Workspace writes that the policy
  permits are still possible from extension code; Sentinel/tool-level checks are not a
  replacement for the OS boundary.

## IPC contract

`lib/sandbox/plugin-worker-protocol.mjs` defines a closed set of operations:

- `plugins.init` loads a bounded list of host-resolved absolute extension paths.
- `plugins.call` invokes a registered tool, command, keyboard shortcut, or autocomplete provider by name with JSON arguments. The executor can also issue authenticated host requests for UI prompts, session-scoped model generation, generic `runtime.api.call` requests through the parent API gateway, and asynchronous host actions.
- `plugins.event` forwards an allowlisted lifecycle event and a bounded session-context
  snapshot.
- `plugins.shutdown` closes extension-owned resources before the executor retires.

The wire contract carries no session identifier, sandbox profile, writable root, or arbitrary
shell command. The session identity and Seatbelt policy are fixed by the trusted launcher
before the worker starts.



## Phase 1–7 implementation map

1. **Feasibility spike:** confirmed the SDK's explicit extension-loading path and noExtensions/additionalExtensionPaths split; the worker imports only host-resolved paths.
2. **Configuration and UI:** the per-package/per-extension Sandboxed controls, default-on behavior, and pi-desk-conf.json persistence are retained behind the currently disabled feature gate.
3. **Worker lifecycle and IPC:** added a per-session worker host, bounded authenticated RPC, cancellation/partial updates, host-request round trips, and asynchronous action delivery.
4. **Remote extension registration:** bridged tools, commands, shortcuts, lifecycle hooks, active-tool deltas, text widgets, UI prompts, model generation, and compatible autocomplete providers.
5. **Split extension loading:** when enabled, sandboxed paths load only in the session executor and explicit opt-outs load in the main runtime and ModelRuntime; with the current gate off, all enabled paths load in the runtime.
6. **Session lifecycle and security:** added root/path validation, per-session Seatbelt execution, project-trust/session snapshots, lifecycle replay after executor recovery, fail-closed provider/MCP behavior, and host-side model authorization without exporting credentials.
7. **Plugin integration:** added adapter coverage for pi-fff, Context Mode, pi-lsp-extension, and pi-web-access, plus a worker-host integration test for tools, commands, shortcuts, nested calls, UI/model host requests, async actions, widgets, and autocomplete.

The implementation and test coverage are committed, but tests/build/lint have not been executed in this GitHub-only coding pass. Live package behavior still needs the user's local test run; the remaining unsupported custom TUI surfaces are listed above.

## Phase 7 integration targets

The worker adapter is designed around these real Pi extensions and their primary agent-facing paths:

- **pi-fff** (ShpetimA/pi-fff): fuzzy file/search tools, command handlers, lifecycle startup/shutdown, read/grep enhancements, and its @ file autocomplete provider. The custom editor rendering and interactive /fff-features TUI remain unsupported because arbitrary custom TUI components cannot cross the process boundary.
- **Context Mode** (mksglu/context-mode, Pi package `context-mode`): its `ctx_*` tools (including `ctx_execute`, `ctx_execute_file`, and `ctx_batch_execute`), doctor/stats commands, lifecycle hooks, tool routing/compaction hooks, SQLite store, and compaction `sendMessage` path. Its MCP bridge starts asynchronously during `session_start`, so its tool registrations must be synchronized back to the parent session after that hook completes.
- **pi-lsp-extension** (samfoy/pi-lsp-extension): LSP/tree-sitter tools, /lsp* commands, lifecycle cleanup, status/notification updates, and language-server child processes. Child processes inherit the per-session Seatbelt policy.
- **pi-web-access** (nicobailon/pi-web-access): web tools, slash commands, keyboard shortcuts, browser-cookie consent prompts, host messages, and tool activation changes. Its text-based activity widget is bridged; actual Chrome/Chromium cookie database and Keychain access may be denied by the session Seatbelt profile, so, if the feature gate is re-enabled, use the per-plugin unsandboxed setting if that capability is required. Custom TUI surfaces remain unsupported.

These are adapter-coverage targets, not a claim that live package installations have been tested. Run the host integration test and then verify each package against the compatibility limits above in a real session.
