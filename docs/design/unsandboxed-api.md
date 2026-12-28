# Session-scoped unsandboxed API gateway

Pi Desk exposes one explicit API gateway per AgentSession. The gateway is an execution-boundary
crossing, not an arbitrary host shell or JavaScript escape hatch.

## Agent-facing tools

- `run_unsandboxed` is registered in the parent runtime. It discovers and invokes active runtime
  plugin tools plus Pi Desk-owned host APIs.
- `run_in_host` is registered for isolated plugin-worker sessions. It delegates to the same
  parent `run_unsandboxed` dispatcher; it does not maintain a second API list or execute a worker
  proxy in the host.
- Both tools accept API discovery and a sequential batch of up to 16 named calls. The dispatcher
  validates every call against the registered TypeBox input schema, checks the session's active
  tool set, rejects unknown or schema-less APIs, propagates cancellation, and preserves structured
  results and per-call failures.
- Worker proxy tools are marked with `__piDeskExecutionLocation: "session-worker"` and are never
  eligible APIs. The `run_in_host` alias itself is also excluded to prevent recursive discovery.

## Registry ownership and lifetime

Each AgentSession owns an independent `UnsandboxedApiRegistry`. Pi Desk registers built-in host
capabilities under explicit owners (currently host file/shell capabilities and the managed
Context Mode process API). Replacing an owner's definitions is atomic; duplicate names across
owners are rejected. Owners can be unregistered independently, and the registry is disposed on
`session_shutdown`. Runtime plugin tools remain in Pi's live per-session tool registry and are
discovered there, so the SDK remains authoritative for their lifecycle and active-tool selection.

Ordinary `bash`, `write`, and `edit` remain session-sandboxed. Their host-side counterparts are
registered as APIs named `bash`, `write`, and `edit` only in sessions where that capability is
allowed; no separate `host_bash`, `host_write`, or `host_edit` agent tools are created.

## Worker-to-host calls

The worker's `run_in_host` tool calls the parent gateway. Internal worker host requests use the
same `runtime.api.call` path, carrying an API name and JSON arguments. The parent resolves that
request through the same gateway, so a worker cannot name an arbitrary parent function or invoke
another worker's proxy.

Managed Context Mode registers `ctx_execute` as a session-owned runtime API. Its isolated
extension uses the generic runtime API process bridge; the parent implementation still enforces
the owning session's approved working roots, process limits, cancellation, output limits, and
Sentinel approval when required. The Context Mode worker does not have a separate
`context-mode.execute` RPC method.

## Background Tasks

The `pi-background-tasks` extension is loaded in the parent runtime because its EventBus-backed
task registry is also the source of truth for the Tasks panel, completion notifications, and
supervisor watches. Its active tools (including `bg_run`) are therefore ordinary runtime APIs
that a worker may invoke through `run_in_host` just like any other runtime plugin API.

The session-bound spawn adapter remains an internal execution-policy hook: it selects the owning
session executor when Seatbelt is active and carries exact Sentinel approval when Sentinel is
enabled. It is not a separate agent-facing host tool or an alternate API registry. With Sentinel
disabled, commands that require review are still kept inside the session executor when that
executor is active; they are not silently promoted to host execution.

## Explicit non-goals

The gateway does not make worker-owned APIs host APIs, does not grant APIs that are absent from
the active tool set, does not bypass the per-session Seatbelt executor, and does not expose
arbitrary code evaluation. Plugin authors should register normal Pi tools in the process where
they are intended to execute; worker plugins use `run_in_host` only for named APIs intentionally
registered by the parent runtime.
