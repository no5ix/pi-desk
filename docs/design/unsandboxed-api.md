# Session-scoped unsandboxed API gateway

Pi Desk exposes one explicit API gateway per AgentSession. The gateway is an execution-boundary
crossing, not an arbitrary host shell or JavaScript escape hatch.

## Agent-facing tools

- One `run_unsandboxed` tool is registered in the parent runtime and activated whenever the session
  has eligible host/runtime APIs. Agents use this same tool whether their other tools execute in
  the parent runtime or in the isolated plugin worker.
- It accepts API discovery and a sequential batch of up to 16 named calls. The dispatcher
  validates every call against the registered TypeBox input schema, runs the API's optional
  `prepareArguments` hook and validates its output, checks the session's active tool set, rejects
  unknown or schema-less APIs, propagates cancellation, and preserves structured results and
  per-call failures.
- Worker proxy tools are marked with `__piDeskExecutionLocation: "session-worker"` and are never
  eligible APIs. The gateway itself is excluded from API discovery to prevent recursive calls.

## Registry ownership and lifetime

Each AgentSession owns an independent `UnsandboxedApiRegistry`. Pi Desk registers built-in host
capabilities under explicit owners (currently host file/shell capabilities and the managed
Context Mode process API). Runtime plugin tools are reconciled from that same session's live Pi
tool registry into a dedicated `pi-runtime-plugin-tools` owner on each gateway request. This
keeps late lifecycle registrations visible while preserving the SDK's active-tool selection.
Gateway-only extension APIs register under their own owner and are not separately exposed as
model tools. The ResourceLoader override attaches the registry to each runtime extension's own
`ExtensionAPI` facade before its factory executes, so registration does not depend on load order
or on the gateway and plugin sharing one facade. Runtime extensions can use
`registerUnsandboxedApiOwner` and retain its disposer; the disposer is identity-safe, so a late
unload callback cannot remove a newer activation.
Replacing an owner's definitions is atomic; duplicate names across owners are rejected. Owners
can also be unregistered explicitly, and the registry is disposed on `session_shutdown`.

Ordinary `bash`, `write`, and `edit` remain session-sandboxed. Their host-side counterparts are
registered as APIs named `bash`, `write`, and `edit` only in sessions where that capability is
allowed; no separate `host_bash`, `host_write`, or `host_edit` agent tools are created. When
Sentinel is enabled, host Bash commands are reviewed when the command classifier requires it,
and every external host-side Write/Edit mutation requires an exact-operation approval. Session
identity, writable roots, and hard-deny path rules are rechecked after the asynchronous review.

## Worker-to-host calls

The worker uses the same parent-registered `run_unsandboxed` tool as the rest of the agent. Internal
worker host requests use the same `runtime.api.call` path, carrying an API name and JSON
arguments. The parent resolves that request through the same gateway, so a worker cannot name
an arbitrary parent function or invoke another worker's proxy. The credential used to return raw
worker results is separate from the credential that reveals internal APIs; only the explicitly
authorized Context Mode worker request receives the latter. That authorization is bound to the exact
host-resolved Context Mode extension entry and its `ctx_execute`/`ctx_batch` tool names, not a
substring match on plugin paths.

Managed Context Mode registers `ctx_execute` as a session-owned runtime API. Its isolated
extension uses the generic runtime API process bridge; the parent implementation still enforces
the owning session's approved working roots, process limits, cancellation, output limits, and
Sentinel approval when required. The Context Mode worker does not have a separate
`context-mode.execute` RPC method.

## Background Tasks

The `pi-background-tasks` extension is loaded in the parent runtime because its EventBus-backed
task registry is also the source of truth for the Tasks panel, completion notifications, and
supervisor watches. Its tool definitions (including `bg_run`, `bg_status`, `bg_logs`, and
`bg_kill`) are captured as one `pi-background-tasks` owner registration and are exposed only
through `run_unsandboxed`; they are not standalone agent tools. A worker invokes them through the
same generic runtime API bridge as any other explicitly registered parent API.

Child process creation is itself an owner-scoped internal API (`spawn_child`) in the same
session registry. The Background Tasks package calls it through the registry's owner-scoped
internal invocation method; it does not own a separate preflight callback or alternate spawn RPC.
The API reviews the original command through the shared Sentinel authorization helper,
then either uses the exact approved host boundary or launches through the owning session executor.
The same approval transport and fail-closed verdict validation also protects structured
Sentinel-approved file mutations.
With Sentinel disabled, commands that would otherwise require review remain inside the session
executor when one is active; they are not silently promoted to host execution. Chat workspaces
retain their dedicated loader and tool-surface policy rather than using this normal-session
activation path.

## Explicit non-goals

The gateway does not make worker-owned APIs host APIs, does not grant runtime plugin APIs that
are absent from the active tool set, does not bypass the per-session Seatbelt executor, and does
not expose arbitrary code evaluation. Explicit gateway-only APIs are available only when their
own registration and authorization permit them. Worker plugins use `run_unsandboxed` only for named
APIs intentionally registered by the parent runtime.
