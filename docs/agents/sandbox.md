# Sandbox — one macOS Seatbelt boundary around the worker and everything under it

The Pi SDK runtime process **is** the worker: the model's tools, the extensions, the in-process
subagents, the background-task extension and every child it spawns run inside it. Under
`PI_DESK_SANDBOX=strict` the trusted launcher (`bin/runtime.mjs` →
`lib/sandbox/launch.mjs:buildWorkerPlan`) spawns it through `/usr/bin/sandbox-exec` with a
generated Seatbelt profile, and **Seatbelt inheritance is the security boundary for the whole
tree**: shell tools, `bg_run` commands, delegated Pi children (`bg_delegate`, Fusion, attested
runs), git, AppleScript helpers — every ordinary descendant of the worker carries the profile.
Strict-mode MCP stdio servers are the deliberate exception: the trusted launcher starts them under
the owning session's immutable profile and capability. HTTP MCP connections remain in the worker.
The checks in TypeScript are diagnostics that name a denial early; the OS is the only enforcement.
There is no second sandbox system and no per-tool permission layer.

## Modes and fail-closed rules

- `PI_DESK_SANDBOX` unset/`off` → spawn exactly as before (`plan: null`).
- `PI_DESK_SANDBOX=strict` → the plan **must** succeed. Every start path (`bin/runtime.mjs
  start`/`--foreground`, the login service `scripts/runtime-service-entry.mjs`) goes through
  `spawnRuntimeWorker`; a refused plan (`!started.ok`) ends the start with the reason. A strict
  worker that cannot enforce is never started unsandboxed.
- macOS only: strict on another platform is a refusal with a reason, never a silent no-op.
- The worker **self-verifies** (`verifySandboxSelf` in `runtime/start.mjs`): it probes that a
  write outside the roots fails, a write inside the project succeeds, and `auth.json` under the
  agent dir is unreadable. Failed probes → the worker exits `4` before it boots any extension,
  session, scheduler or socket. `recordWorkerSandboxStatus` writes
  `<agentDir>/pi-desk/runtime/sandbox-status.json`; `node bin/runtime.mjs status` prints the
  line (`sandbox      strict · enforced (…, 3 probes passed)`) and `runtimeLaunchLine()` carries
  the sandbox suffix, so the launcher banner says what it started.

## The policy (one profile, generated, never hand-written)

`normalizePolicy` (`lib/sandbox/core.mjs`) canonicalizes every path (macOS `/tmp` **is**
`/private/tmp`; `isPathInside` is boundary-aware, `/tmp/pi-sibling` is not inside `/tmp/pi`)
and refuses a project root inside a sensitive-read denial. `buildSeatbeltProfile`
(`lib/sandbox/seatbelt.mjs`) emits `(version 1)`, `deny file-write*` with a named
`allow file-write*` list, `deny file-read-data` over sensitive files, the pty allowances
(`/dev/ptmx`, `/dev/ttys…`) for terminal children, and path-anchored regex allowances for
same-directory sidecars. SBPL regexes are plain quoted strings — `#"…"` raw strings are not
accepted by the profile grammar, and the double-escaped `\\.sqlite` (regex `\\.`) silently
stops matching. The generated profile at `<agentDir>/pi-desk/runtime/sandbox-profile.sb` is
syntax-gated with `sandbox-exec -f … /usr/bin/true` before the worker spawns.

- **Writes**: the worker profile carries **no project-root write allowance at all**
  (`buildWorkerPlan` passes `projectRoots: []`): every project/worktree write is
  performed by a per-session executor (see below), and `pi-web/allowed-roots.json`
  and `PI_DESK_SANDBOX_PROJECTS` do not expand strict mode. The worker's writable set is
  the named writable subpaths of the agent
  dir (`sessions/`, `chats/`, `background-tasks/`, `scheduled-tasks/`, `pi-web/`,
  `pi-desk/runtime/`, and the `trust.json.lock/` lock directory), the explicitly listed state
  files, and the named host-owned scratch subtrees under `/tmp/pi` (`tmp/`, `sock/`, `home/`,
  `npm-cache/`, `delegate-agent/`) — **the shared scratch root `/tmp/pi` itself is not a writable
  root** (the `narrowTmp` block in `lib/sandbox/seatbelt.mjs`). `permissionSettings.writableRoots`
  from Settings → Permissions is a user grant: it joins **only** the per-session executor layer
  (a session's own workspace is granted to its own executor separately), never the shared worker
  or the task-child base profile. Atomic
  replacement gets a path-anchored, UUID-shaped temporary-file allowance for each listed state
  file (for example `.web-push.json-<uuid>.tmp`), plus `file-write-create` and `file-write-unlink`
  allowances on the agent dir: the kernel checks a **create against the parent directory** and a
  rename against the **source's unlink**, so temp+rename into the agent-dir root needs both
  components explicitly, and a child profile built by appending denies cannot re-open a write the
  worker profile denies (deny-priority). SBPL `(subpath X)` matches as a **string prefix**, not a
  path-component boundary: `(subpath /tmp/pi)` reaches `/tmp/pi-sibling-*` too — the scratch root
  is therefore never granted as a subpath, and the mandatory table pins sibling paths unwritable.
  In-process extension stores under HOME get one named allowance when they need a sqlite journal
  — today `~/.context-mode` (the HOME **root** stays non-writable, so a new store surfaces as a
  visible denial and a deliberate allowance, never as a widened rule).
- **Write denials inside the project**: `.env`, `.env.*`, `*.pem`, `*.key`, `.git/**`
  (deny-inside-allow precedence: the deny rules are emitted after the allows).
- **Reads**: broad by design, except the sensitive set — `~/.ssh`, `~/.aws`, `~/.gnupg`,
  `~/.netrc`, `~/.git-credentials`, `~/.pypirc`, `~/.gem/credentials`, `~/.vault-token`,
  `~/.password-store`, `~/.config/gcloud`, `~/.npmrc`, `~/.docker`, `~/.azure`, `~/.kube`,
  `~/Library/Keychains`, `~/.terraform.d/credentials.tfrc.json`, `~/.config/gh`, plus the
  stores added for the read-model completion: `~/.config/git/credentials` (XDG git
  credential helper), `~/.dockercfg`, `~/.config/containers` (podman authfile),
  `~/.config/npm`, `~/.config/configstore`, `~/.config/aws-sso`, `~/.aws-sso`, `~/.boto`,
  `~/.gsutil`, `~/.oci`, `~/.bluemix`, `~/.config/openstack`, `~/.config/doctl`,
  `~/.config/azure`, `~/.config/pypoetry`, `~/.subversion/auth`, `~/.acme.sh`, `~/.copilot`,
  `~/.op`, `~/.lastpass`, `~/.huggingface`, `~/.cache/huggingface`, `~/.android/adbkey`,
  `~/.m2/settings-security.xml` — and the agent dir's `auth.json`, `oauth.json`, `models.json`, `mcp.json`,
  `mcp-auth.json`. **Content-only enforcement** (`file-read-data`, base and session layer alike):
  stat/list metadata of a store stays visible — SDKs lstat credential paths during model
  discovery and `ls ~/.ssh` is an ordinary operation; the bytes are EPERM. `.env` and `.env.*`
  **contents** are denied recursively by path regex (the common project credential file);
  a committed `.env.example` template is denied too — path enforcement cannot see content.
  `*.pem` / `*.key` are deliberately NOT read-denied by name: they are overwhelmingly public
  certificates and source material, and blanket name denials break the intended broad
  readability; private-key stores are covered by the entries above. The kernel matches the
  **resolved** path, so a symlink inside a project pointing at `~/.ssh/id_rsa` lands on the
  denial (pinned by the seatbelt-proof symlink probes). `models.json` is brokered for ModelRuntime consumers. The materialized
  broker directory is denied to shell/background-task child profiles and additionally blocked
  by the host's agent-tool guard (below). Enabled in-process extensions remain trusted in the
  worker address space; strict-mode MCP stdio processes instead receive only their owning
  session's immutable profile through the trusted launcher. Network is **unrestricted** (documented exfiltration surface);
  the read denials keep the worst paths out of reach.
- **OS-gated inspection binaries (`ps`, `top`) run host-mediated.** macOS refuses `execve` of
  entitlement-gated system binaries from **any** sandboxed process: `/bin/ps` carries
  `com.apple.private.persona-mgmt` + `com.apple.system-task-ports.read`, `/usr/bin/top`
  carries `com.apple.system-task-ports.read`, and AMFI answers EPERM at execve inside every
  Seatbelt container, including a bare `(allow default)` one (measured; a script named `ps`
  execs fine, so it is never a name rule). No Seatbelt profile can widen platform policy.
  The session's `PATH` shims (`bin/ps`, `bin/top`) route those invocations to the existing
  per-session broker socket: the bearer gates the request, `lib/sandbox/inspect-command-policy.mjs`
  validates the fixed binary and a strict **read-only** argument grammar (top's file output
  `-O`, `-daemon`, and `-watch <pid>` are refused), the launcher spawns the fixed absolute
  binary unsandboxed with a byte cap and timeout, and the connection answers at most one
  command. This is not a command allowlist: the session shell executes every command the OS
  permits (ls/find/grep/cat/head/tail/which/file/stat/lsof/df/du/uptime/vm_stat/sysctl … all
  run in-sandbox, pinned by the seatbelt-proof command table); only the two OS-gated
  inspection binaries are brokered, exactly as Git is. The Git shims/broker and the direct Git
  exec deny are untouched.
- The runtime socket moves to `<scratch>/sock` (`PI_RUNTIME_SOCKET_DIR`) because the profile
  writes are `/tmp/pi`-rooted and the default `/tmp/pi-desk` is not.

## Credentials never cross the boundary by file

The sandboxed worker cannot read the contents of the real `auth.json`/`mcp.json`. Metadata lookups (`lstat`/`stat`) remain allowed because the Pi SDK checks credential-file metadata during model discovery; denying metadata as well would break model loading without improving credential confidentiality. The trusted launcher writes a
0600 snapshot of the brokered files (`openCredentialSnapshot`: `auth_json`, `models_json`,
`mcp_json`, `mcp_auth_json`), opens it, **unlinks the path**, and passes the fd in stdio slot
5 (`PI_DESK_BROKER_FD`); the parent closes its copy immediately after spawn. The worker reads
the fd in `runtime/start.mjs`, parses it into `globalThis.__piDeskBrokeredAgentFiles` (declared
by `lib/sandbox/agent-files.ts`), closes the fd and deletes the env var — so no descendant inherits the fd, and no
secret ever sits at a readable path. Consumers are aimed at brokered material:
`ModelRuntime` gets `brokeredCredentialStore`/`brokeredRuntimeOverrides`
(`lib/model-runtime.ts`, `lib/model-discovery-auth.ts`, `lib/provider-usage.ts`); MCP config
reads go through `globalMcpConfigPath()`/`brokeredMcpConfigDir()`
(`lib/mcp-config-read.ts`, `lib/mcp-host.ts`); `lib/rpc-manager.ts` always builds the session
on a **pi-desk-built** `ModelRuntime` (the SDK default runtime reads the real stores and dies
under the profile). Real credential files stay **writable** (login and MCP-editor flows write
them from the web process; a sandboxed worker that writes them writes through the same named
allowance) while **reads** of the real paths stay denied — the broker fd is the only credential
read path.

The brokered copies live under `<agentDir>/pi-web/sandbox-broker` and are minted by the
**trusted launcher at spawn, outside the sandbox** (`materializeBrokerSnapshotFiles` in
`lib/sandbox/launch.mjs`, called by `spawnRuntimeWorker` in `bin/runtime.mjs`, from the same
snapshot that crosses on the fd). All four keys are written every spawn — an absent snapshot key
becomes an explicit empty file, so a consumer never falls back to the OS-denied real file — the
directory is 0700 and the copies 0600. The worker profile allows **reads** of that directory and
denies every write: `(deny file-write*)` plus op-specific `(deny file-write-create)` and
`(deny file-write-unlink)`. The op-specific denials are load-bearing: SBPL resolves create/unlink
checks against the directory a path enters, and the scratch's op-specific
`file-write-create`/`file-write-unlink` allowance on the agent dir outranks a wildcard denial for
those operations — without them a sandboxed process can mint and delete names **inside** the broker
directory (measured under `sandbox-exec`; pinned by the broker suite in
`lib/sandbox/seatbelt-proof.test.mjs`). Consumers only read the copies:
`materializeBrokeredFile` returns an existing copy and never rewrites it, and under strict mode a
missing copy is `null` — fail closed, the worker never attempts a write there (rewriting an
existing broker copy from inside the sandbox is the EPERM that killed new-session initialization).
The gateway-owned Next.js server inherits the same Seatbelt profile but does not receive the
worker's private broker fd, so its model/config routes read these host-written copies;
strict-mode model loading fails closed if either brokered model file is missing.

The broker copies have a **lifetime**, and that is not a detail: the runtime daemon lives for
days, and `ModelRuntime.refresh({ allowNetwork: false })` only re-reads these files — the real
ones are OS-denied — so copies frozen at spawn freeze the worker's model catalog, credentials
and MCP config at the spawn moment. Measured outage: the provider catalog was refreshed after
the daemon booted (`models.json` lost `ukisai/Swift-Qwen4-35B-A3B-GSQ-RCO-GGUF:IQ3_S`, gained
`Swift-1.5-Qwen3.8-Flash-Next-…`); the web process reads the real files and showed the new
model on the new-session composer, while the worker's scope resolution still found the
configured default in its frozen catalog and started the session on it — the provider answered
`404 model_not_found`. So the **trusted child launcher** (`bin/child-launcher.mjs` — the
long-lived, unsandboxed, token-authenticated server the worker already uses for shell children,
Git and executors) serves a narrow `broker-refresh` request: it re-reads the real agent-dir
files (`readBrokerSnapshotParts` in `lib/sandbox/launch.mjs`), re-mints the copies with the
same 0700/0600 modes (`materializeBrokerSnapshotFiles`), and returns the fresh payload; the
worker client `lib/sandbox/broker-refresh.mjs` applies it to `__piDeskBrokeredAgentFiles` (the
per-session delegate agent dirs are built from it). `lib/model-runtime.ts`'
`refreshBrokeredFilesFromHost()` fires the seam before every offline refresh of the shared and
the per-project runtimes — gated on `hasBrokeredAgentFiles()`, at most one request per 2 s
window, concurrent callers share it, every failure resolves null and leaves the spawn-time
copies (the worker degrades to the old behaviour, never to a dead session start). The gate is
the same token as `start`; no new data class crosses the boundary (the launcher brokers
exactly these files at spawn), and the copies stay write-denied to every sandboxed process —
the refresh runs in the trusted launcher, never inside the sandbox.
 In strict
mode, Pi Desk also loads
`createBrokerReadGuardExtension` (`lib/sandbox/broker-read-guard.ts`): its host-managed
`tool_call` hook rejects agent tool requests whose file paths overlap that directory,
including requests targeting a parent directory that could recursively enumerate it. Paths
are resolved through existing symlinks before comparison. This applies to normal sessions,
chat workspaces, and subagent sessions. It does not block ModelRuntime/MCP's direct host reads.
Enabled third-party in-process extensions are trusted by the operator through their enabled state in the Plugins tab. They execute in the worker address space and may access provider credentials; Seatbelt still restricts filesystem access for the process tree, but it cannot isolate in-process extension code.

## Children: trusted host launch, restrictive child profile

`agentChildEnv` (`lib/sandbox/launch.mjs`) strips the worker's private credential and runtime
coordinates (`PI_DESK_BROKER_FD`, `PI_RUNTIME_TOKEN`, `PI_WEB_GATEWAY_OWNED`) and moves
`HOME` (and the XDG dirs) into `<scratch>/home`. The scoped child-launch socket is retained only
by trusted protocol clients. Strict-mode Bash, background-task, and MCP stdio clients use it; the
launcher token and session capability travel over a private one-shot descriptor, never in the
child environment. The launcher removes the socket before constructing the actual command
environment. Generic children do not receive `PI_CODING_AGENT_DIR`.

The trusted launcher (`bin/child-launcher.mjs`) is started by the unsandboxed runtime launcher
as a sibling of the Seatbelt worker. It accepts a narrow request over a mode-0600 Unix socket and
selects a host-owned immutable profile: the generic runtime-child profile for ordinary task
children, or the registered session profile when a valid session capability is supplied. The
generic profile remains at a real filesystem path inside a host-owned mode-0700 temporary
directory; the profile file is mode 0400 and the worker profile explicitly denies reads and writes
to that directory. Session profiles are built separately from the host-registered workspace and
permission snapshot. The launcher validates the canonical, non-symlink profile path, ownership,
permissions, file type, and size, then invokes `sandbox-exec -f <real-path>`. The launch token,
optional session capability, and optional configured MCP environment travel through a private
one-shot descriptor, never in the child environment; the bootstrap path is unlinked before startup.
This avoids relying on macOS `sandbox-exec` opening a profile through `/dev/fd/N`. The worker
cannot read or replace profiles, and cannot choose a session profile without a valid registered
capability. The session profile repeats the worker's filesystem policy and adds explicit read,
write, create, and unlink denials for the materialized broker directory and the delegate agent
directory. The broker validates the canonical working directory against the registered session
roots, constructs a host-controlled private temp environment, and kills the child process group
when its client disconnects, the worker exits, or the host launcher shuts down.
The in-worker client source (`lib/sandbox/child-launch-client.mjs`) is loaded into the worker at
startup and passed to Node as inline code, rather than executed from a worker-writable file. It
sends the bounded launch request and proxies stdin/stdout/stderr and signals; it has no host
filesystem or process-launch authority.

Strict-mode Bash, background-task, and MCP stdio launches use this host service instead of
calling nested `sandbox-exec`. If the host launcher or the owning session capability is unavailable,
the client fails closed; it never runs the command directly. Brokered ModelRuntime and MCP
configuration reads remain in the worker address space; strict-mode MCP stdio children receive
only their session profile and configured environment. Generic child processes receive the more
restrictive profile and cannot read or modify the brokered copies.
Nested Pi-agent delegation remains refused in strict mode until its credential access can be
isolated from its shell tools.

**MCP trust boundary:** an MCP server whose config is enabled is treated as explicitly trusted by
the operator, just like an enabled plugin. In strict mode, stdio servers are launched through the
trusted host launcher with the capability of their owning session, so their process trees receive
that session's immutable Seatbelt profile (workspace and explicitly authorized writable roots;
foreign-session writes remain denied). The worker cannot choose a profile or forge a capability.
The server's configured environment travels in a separate host-validated channel; host-managed
sandbox, session, credential, and temporary-directory variables cannot be overridden. If the
launcher or capability is unavailable, MCP startup fails closed. Outside strict mode, the SDK
stdio transport remains unchanged. Disabling the MCP server prevents registration. Project-scoped
MCP entries still require the existing project-trust approval; enabling an entry does not bypass
that separate trust gate.

The worker and gateway retain broker access because ModelRuntime and MCP configuration loading
need the brokered copies. The nested child profile is therefore a necessary separate boundary, not
an optional hardening layer: the worker profile alone cannot distinguish the worker from its
children. Generic shell/background-task child processes cannot read or modify
those copies under their additional child profile. The MCP host and enabled in-process extensions
are trusted code in the worker address space; strict-mode MCP stdio children instead use their
owning session profile. The structured agent read tool also retains its broker-directory guard. The broker files
remain mode 0600 as defense in depth. models-store.json is not added to the read-deny set in
this change: the current ModelRuntime refresh path still reads it directly and does not expose a
brokered override for that file.

The background-tasks extension is **vendored** (`packages/pi-background-tasks`, a `file:`
dependency; ISC, full TS source shipped) precisely to route its child spawn sites through that
seam: `src/core/host-env.ts` (+ compiled `dist`) exposes `hostChildEnv`, and `registry.ts`
(both the `bg_run` shell and `bg_delegate` spawns), `fusion/pi-child.ts`, `delegate/launch.ts`
and `attested-pi-run.ts` build every child env through it. Patch both `src` and `dist` when
touching the seam — the runtime loads `dist`. **Loading path, pinned:** the SDK resolves the
`npm:pi-background-tasks` settings entry in the agent-dir npm store
(`~/.pi/agent/npm/node_modules/pi-background-tasks`), not in the repository's `node_modules` —
the store entry must be a symlink to `packages/pi-background-tasks` (the pre-symlink store copy
is kept as `pi-background-tasks.pre-vendor-2026-12-18`), and a plugin update through the app
replaces the symlink, after which the seams silently stop running (the children stay inside the
inherited OS profile, but lose the env hygiene and the brokered delegate agent dir).

**In-process subagents** (`create_subagent`/`Agent`) run inside the worker and simply inherit
the profile and the brokered ModelRuntime; only the separate `pi` CLI children need the
delegate dir. The gateway-owned Next.js web child, started by the worker, inherits the profile
too (its PTY needs are the profile's pty allowances); in the dev flow the web process is the
launcher's child, outside the sandbox, and the runtime is the sandboxed side.

## Gate tests — never weaken these

- `lib/sandbox/seatbelt-proof.test.mjs` is the worker **OS-enforcement gate**: it spawns
  real `sandbox-exec` processes and asserts write-inside / write-outside / child-inherit /
  sensitive-read-denial / broker-fd behavior.
- `lib/sandbox/child-launcher.test.mjs` is the **host-launched child OS-enforcement gate**. It
  must run from an unsandboxed macOS test process and proves that the sibling launcher can start
  a child with the broker-denying profile even when nested `sandbox-exec` is unavailable.
- `lib/sandbox/sandbox.test.mjs` pins the pure logic: canonicalization and boundary math, the
  root cap, sensitive reads, profile shape, child-launch client routing, child-env hygiene, and
  the snapshot fd lifecycle (0600, unlinked, parsed keys).

## Files

`lib/sandbox/core.mjs` (policy, paths, sensitive sets) · `lib/sandbox/seatbelt.mjs` (SBPL) ·
`lib/sandbox/launch.mjs` (plan, snapshot fd, status, self-verify, `agentChildEnv`,
delegate dir) · `lib/sandbox/child-launch-client.mjs` · `lib/sandbox/agent-files.ts` (brokered reads for TS consumers) ·
`lib/sandbox/broker-refresh.mjs` (worker client: re-mint the broker copies through the trusted launcher) ·
`lib/sandbox/session-protocol.mjs`, `lib/sandbox/session-context.mjs`,
`lib/sandbox/session-executor-registry.mjs`, `lib/sandbox/session-tools.ts` (per-session relay),
`lib/sandbox/vendor/session-tools.bundle.mjs` (vendored pi tool graph; `npm run session-tools`),
`bin/session-executor.mjs`, `scripts/build-session-tools.mjs` ·
`lib/sandbox/seatbelt-proof.test.mjs`, `lib/sandbox/child-launcher.test.mjs`, `lib/sandbox/sandbox.test.mjs` ·
`bin/runtime.mjs` (`spawnRuntimeWorker`, host child launcher, status/launch line) · `bin/child-launcher.mjs` · `runtime/start.mjs` (bootstrap,
self-verify, delegate dir) · `scripts/runtime-service-entry.mjs` (service start goes through
the same seam) · `lib/model-runtime.ts`, `lib/model-discovery-auth.ts`, `lib/provider-usage.ts`
(brokered credentials) · `lib/mcp-config-read.ts`, `lib/mcp-host.ts`, `lib/mcp-transport.ts`
(brokered MCP config, MCP child env) · `lib/rpc-manager.ts` (pi-desk-built ModelRuntime per
session) · `packages/pi-background-tasks/src/core/host-env.ts` + the four patched spawn sites
(vendored extension).


## Per-session executors

With `PI_DESK_SANDBOX=strict` every model-controlled filesystem operation runs in a
**per-session executor**: a lightweight `sandbox-exec`-wrapped Node process, not a Pi SDK
runtime. The runtime-side registry (`lib/sandbox/session-executor-registry.mjs`) maps a
host-owned session id to exactly one executor, launched lazily on the first operation through
the trusted child launcher (`bin/child-launcher.mjs`, `type: "executor"`), which rebuilds the
immutable session context host-side from the host-registered session workspace and permission
snapshot. Model-supplied roots, profile paths, and temp paths are never accepted.

The **effective executor policy** is assembled host-side by `bin/child-launcher.mjs`: the base
task-child profile (`task-child-restricted.sb` — the worker policy plus the broker/delegate
denials, which grants **no project-root writes**) plus the session's Seatbelt layer from
`buildSessionSeatbeltLayer`, written as a per-generation file inside a host-owned 0700 directory
the worker profile denies reading, and applied with `sandbox-exec -f`. The `sandbox-profile.sb`
visible to a session is the **worker** profile — it intentionally lists no workspace and is not
the effective executor policy.

- **Immutable context** (`lib/sandbox/session-context.mjs`): the canonicalized workspace,
  Settings `writableRoots` / `denyRead`, a private temp dir `/tmp/pi/sessions/<id>` (0700,
  owner-checked, the process `TMPDIR`), write denials for every **foreign** session root
  (the base child profile allows no project roots; the session layer grants only the owning
  session's roots and re-denies foreign roots last — defense in depth for a foreign workspace
  nested inside an allowed root — while reads remain open by design), a write-only denial for the
  shared `~/.pi/agent/sessions` tree (SDK persistence stays readable but executor writes are
  blocked), and the project deny set. Reads across workspaces and session temp directories remain
  open; only built-in credential protections and explicit Settings `denyRead` entries block reads.
  SBPL is deny-priority for file operations, so allowances never override these denials.
- **Tool relay** (`lib/sandbox/session-tools.ts`): `read`, `write`, `edit`, `grep`, `find`,
  `ls` are pi's own tool definitions whose execution moves whole-call to the owning session's
  executor over the NDJSON RPC of `lib/sandbox/session-protocol.mjs`; the implementation graph
  is vendored into `lib/sandbox/vendor/session-tools.bundle.mjs` by
  `scripts/build-session-tools.mjs` (run `npm run session-tools` after an SDK bump). `bash`
  keeps pi's implementation and the project-command environment in the runtime and delegates
  only the spawn, which lands inside the same session profile.
- **Fail closed**: a missing, dead, or unregistered executor fails the tool call; there is
  never an unsandboxed local fallback, and no model-supplied session id, root, profile or
  temp path is trusted.
- **Background-task readiness**: the bundled task extension loads inline per session with its
  spawn bound to the owning session's capability (`createSessionScopedBackgroundTasksExtension`).
  The capability is resolved **on the spawn and awaited** (`resolveSessionTaskSpawnCapability`):
  a not-ready executor — still launching from the eager session-start launch, retired by a
  newly registered overlapping root, or dead with its lease — is relaunched and the spawn waits
  for it; only a genuine launch failure refuses the task. The package's spawn contract accepts
  `ChildProcess | Promise<ChildProcess>` and awaits it at every injected site (shell task,
  delegate child, attested run, reload shell), so one unlucky `bg_run` no longer decides the
  task's fate. The registry's lease-close handler retires a record only for its **current**
  lease: a destroyed retired generation's close must not mark a relaunching generation dead,
  and a launching request whose lease closes rejects fast instead of sitting out the 15 s ack
  timeout. Pinned by the launch-stability cases in `lib/sandbox/session-executor-registry.test.mjs`
  and the capability cases in `lib/background-tasks/extension.test.mjs`.
- **Ownership**: a worker session owns its executor; subagents — **including nested
  subagents** — and the supervisor evaluator resolve to their **root worker** session and share
  its OS permissions. The host writes the resolved root into the subagent metadata's
  `rootSessionId` at spawn (`lib/subagent-runtime.ts`), so a resumed nested child
  (`startRpcSession` → `readSubagentSandboxOwnership` in `lib/subagents.ts`) lands on the same
  executor the spawn used; legacy entries without the field fall back to the direct
  `parentSessionId` (the direct parent, which the older spawn also gave the child). A metadata
  entry that exists but fails validation relays to no executor and registers no record (fail
  closed). The owner id is host-chosen: no model/tool argument can select an executor, and an
  owner with no registry record fails at the first operation. Forks and independent sessions
  carry no subagent metadata and own their own executors. The evaluator's
  read-only surface is application-level tool selection, not a separate OS profile. Subagents
  share the root worker's scratch HOME/TMPDIR (`/tmp/pi/sessions/<root>`) on purpose: the scratch
  is the worker session's shared writable workspace, **not an identity or confidentiality
  boundary** (cross-workspace and cross-session-temp reads are open by design). `PI_SESSION_ID`
  identifies the logical Pi session; executor ownership identifies the root worker. Integration
  tests must identify a session by its Pi session id, never by a HOME/TMPDIR marker. Chat
  workspace sessions are outside the relay.
- **Subagent worktrees**: `git worktree add/remove` mutates the repository's common `.git`
  directory and therefore does not run inside the session executor. The worker requests only
  the fixed create/remove operations over its authenticated session capability; the host
  launcher derives the repository from that session's registered workspace, restricts generated
  names and removal paths to the managed `<repo>-worktrees` directory, and runs Git outside
  Seatbelt. The resulting checkout is then added to the owning session's writable-root snapshot
  for its executor. No worker or executor receives general `.git` write permission.
- **Git command broker**: the session executor prepends the trusted `bin/git` shim to
  Bash's PATH. The shim sends the argv vector, the current directory and the session's bearer
  token over a private, generation-specific Unix
  socket inside that session's 0700 scratch directory. The socket
  is host-owned and cannot be unlinked or replaced by the worker. The host validates the request in `bin/child-launcher.mjs` and runs the real Git binary
  under a separate per-session Seatbelt profile. SSH transport spawned by that broker carries the same host-issued session capability back to the launcher; the launcher validates its working directory against that session's registered workspace, not the runtime's startup-time project roots. This allows an independently opened project or worktree to push without making it globally approved or weakening cross-session isolation.
  - **Reachability is not ownership, and Seatbelt cannot supply it.** There is no SBPL operation
    over a Unix socket connect, every session runs as this uid, the socket is 0600 uid-owned, and
    `/tmp/pi/sessions` is listable by design — so a process in one strict session can find and
    connect to another live session's broker socket. Measured on macOS 27.3 / Git 2.54: an alien
    `git-command` frame was answered by a *foreign* session's own broker with that session's
    cwd-check error, which means a cwd inside the victim's workspace would have run Git there
    under the victim's metadata allowance. The barrier is therefore a per-generation bearer token
    (`gitToken`, `lib/sandbox/git-broker-auth.mjs`), minted by the launcher and required on every
    command; a missing, mismatched, stale-generation, or foreign session's token is refused before
    any Git process starts, and the launcher integration test proves — by a child census of the
    launcher process — that a refused frame spawns nothing at all.
  - **The bearer's visibility, stated exactly.** The token exists in the launcher's session record
    (the broker's comparison point) and in the executor process environment, and the executor
    **forwards `PI_DESK_GIT_COMMAND_TOKEN` into every Bash child** so the PATH shim can present it:
    the token is readable to any command running inside the owning session (plain shell expansion;
    the integration test reads live bearers this way on purpose). It is not a secret from the
    owning session, and it is deliberately kept out of everything else — the `executor-launched`
    response carries no `gitToken`, the runtime registry never holds it, and it is written to no
    file. What keeps a *foreign* session from taking it is OS process-env privacy, not Seatbelt:
    measured on macOS 27.3 from inside a real session sandbox, sysctl `KERN_PROCARGS2` (the
    interface `ps eww` uses) returns argc and the execfile with argv and env **redacted for every
    pid, same-uid included**. The harness asserts exactly that: a sandboxed session-A process runs
    the raw `KERN_PROCARGS2` probe and `ps eww` against a live Bash child of session B and must
    not see B's bearer. If a future macOS starts exposing cross-process env again, that test fails
    and the fix is OS peer credentials on the broker (`getpeereid` plus the launcher's registered
    session-pid ancestry) — never a relaxation of this sentence. The worker/executor profile denies writes
  to the entire `.git` directory (and to a linked worktree's `.git` pointer file) and denies
  direct execution of Git binaries/helpers; only the trusted PATH shim is executable. Only the brokered Git process receives a
  write allowance for the host-verified common Git directory; it remains confined to the
  session workspace and configured writable roots, with sensitive-write and hook-directory
  denials reasserted. This is necessary because linked worktrees keep their index/HEAD in a
  per-worktree gitdir but share objects, refs, and config in the common gitdir.
- **Git command policy**: ordinary built-in Git commands are available through the broker.
  Repository redirection options, aliases/external subcommands, unsafe executable Git config,
  low-level ref/object maintenance, direct `send-pack`/`fast-import`, force pushes and
  refspecs, remote deletion, force branch/tag rewrites, reflog destruction, host-owned worktree
  mutations, command-executing modes, and `--no-verify` are rejected. The host forces the existing read-only `pre-push` hook path;
  that hook permits branch/tag creation and fast-forward branch updates, but rejects remote
  ref deletion, tag replacement, and non-fast-forward updates.
- **The hook is not the non-fast-forward enforcement point.** Measured on Git 2.54
  (Apple Git-157), Git starts the `pre-push` hook with an **empty stdin** for a plain,
  non-forced non-fast-forward update — a create, a fast-forward, and a *forced* update each
  feed the hook a ref line, that one feeds none — so the hook's per-ref loop never sees the
  update it exists to reject and only the remote refuses the push ("the tip of your current
  branch is behind its remote counterpart"), while `--force`, `+refspec` and `--delete` are
  already refused by the argv policy above. The broker therefore gates that shape itself:
  `describePushUpdates` (`lib/sandbox/git-command-policy.mjs`, sharing one argv split with the
  policy so a leading `-c` cannot be a refspec in one view) names the remote ref, and
  `lib/sandbox/git-push-preflight.mjs` resolves the local commit, the remote tip
  (`ls-remote`) and the ancestry (`merge-base --is-ancestor`, where an unknown remote tip is
  the same non-fast-forward), answering with the hook's own sentence before Git starts. A
  shape it cannot name — a multi-ref mode, a branchmap, `--repo`, an unreachable remote, a
  detached HEAD with no refspec, a `merge-base` that never answers, a remote or ref name
  shaped like a Git option (measured: `git ls-remote --upload-pack=/tmp/evil <repo>` runs that
  path as the remote helper, and `git ls-remote -- <repo> <ref>` answers with **no output**,
  which the gate would read as a creation) — runs unchanged: the gate blocks on evidence,
  never on a guess, and it never passes worker text to Git as an option. Worktree add/remove/move/prune
  remain host-owned operations. The Git panel's host-side `GitService` also refuses force pushes
  and remote branch deletion, so those two dangerous operations are blocked through both Bash
  and the UI/API paths. Git's system/global config and credential helpers are not inherited by
  the broker; SSH transport continues through the existing GitHub-only transport shim. Direct
  worker access to shared Git metadata is never granted.
- **Lifecycle**: policy material is a snapshot taken at registration; a workspace/settings
  change retires the running executor (with temp cleanup) and the next operation launches
  a new one under the new immutable policy. Wrapper destroy releases its executor; runtime
  shutdown calls `releaseAll()` as a backstop; the child launcher sweeps an empty
  `/tmp/pi/sessions` root on exit (a non-empty root means live sessions, never touched).
  Retirement has exactly one RPC-side owner: the registry's single long-lived connection
  declares `lease: true` in its `hello` (the `ready` frame answers `lease: true`), and the
  executor retires only when **that lease** closes, the owner process dies, or a signal
  arrives. A non-lease RPC connection — a probe, a test door, any extra client — is work
  traffic: its close must never retire a live executor, because a retired executor makes
  the launcher's lease cleanup unlink the profile that session is still running under
  ("`sandbox-exec: …/session-…sb: No such file or directory`"). A second lease claim over
  a live lease is refused. Pinned by `lib/sandbox/session-executor-lifecycle.test.mjs`
  (plain-node, runs inside a strict session where the OS gate suites cannot).

Gate tests: `lib/sandbox/session-executor.test.mjs` (real `sandbox-exec` isolation, live
executor RPC), `lib/sandbox/session-executor-lifecycle.test.mjs` (lease-owned retirement:
non-lease RPC closes never retire a live executor, the lease close does),
`lib/sandbox/session-executor-registry.test.mjs` (routing, lazy launch, foreign
roots, fail-closed, retirement, release), `lib/sandbox/session-context.test.mjs`,
`lib/sandbox/session-tools.test.mjs`, `lib/sandbox/git-command-policy.test.mjs`, `lib/sandbox/git-broker-auth.test.mjs`
(the broker's ownership check: exact bearer only, missing/wrong/short refused, no timing oracle),
`lib/sandbox/git-push-preflight.test.mjs` (the push gate's verdicts and the questions it asks, with a fake Git), and the Git broker integration in `lib/sandbox/child-launcher.test.mjs`.

**Running these from inside a strict session.** The OS-enforcement gate tests spawn `sandbox-exec`
and exec Git binaries directly, both of which a worker profile denies
(`process-exec` → `Operation not permitted`, nested `sandbox_apply: Operation not permitted`), and
several fixtures write under the shared `/tmp/pi` root or a *foreign* session temp directory, which
the session layer denies. They must run from an unsandboxed macOS terminal: a test process that is
itself inside a session sandbox fails those cases on the environment, not on the code. The pure
policy and registry suites do run there — `git-command-policy`, `git-push-preflight`'s fake-Git
cases, `git-broker-auth`, `session-executor-registry`, `session-tools`,
`git-transport-policy` — and are the honest in-sandbox subset.

### Observability: the Resource dashboard reads this tree, read-only

The Resource page's architecture section ([resources.md](resources.md)) is a **display-only**
consumer of this architecture — it changes no launch, lease, rotation, or cleanup semantics:

- The executor answers a bounded, read-only `status` RPC op (pid, uptime, a self-measured
  `process.cpuUsage()` delta, RSS, heap, live bash/tool run counts, shutdown state). It is an
  extra RPC client: claiming it never takes the lease and its close never retires the executor.
- The launcher answers a `launcher-status` frame: its own self-counters, the executor
  pid/generation/start-time bookkeeping, and every tracked child (task, session-task,
  git-command, git-transport, git-worktree) with `ps -p` counters read only for pids the launcher
  itself names — a child that exited between bookkeeping and the read reports no counters.
- The registry's `summarize()` carries each session's state (`idle` = registered, no process),
  generation (parsed from the executor's **generation-scoped socket name** — an identity for the
  page, not a bearer to use), and pid. The runtime exposes all three as the single bounded
  `runtime.processes` method.
- The answer carries **no** token, socket path, profile path, temp dir, command line, or profile
  content. `lib/resource-monitor/process-tree.test.mjs` greps the payload for those shapes, and
  the web builder never claims Seatbelt on a platform that does not have it.

## Pi Desk Permissions settings

The runtime reads the Pi Desk-owned permission configuration from
`~/.pi/agent/pi-desk-permissions.json`. The Settings panel's **Permissions**
category is the supported editor for this file. It stores:

- `mode`: `off` or `strict`.
- `writableRoots`: additional writable directories only. The current session's
  workspace is granted separately to its executor and is intentionally not stored here;
  Pi Desk's required agent-data locations are managed by the host.
- `denyRead`: additional paths denied by the Seatbelt profile.

The `/tmp/pi` scratch boundary and built-in credential read protections are not
removed by ordinary writable-path settings. Network access and shell execution
remain allowed; child processes inherit the OS sandbox. Permission settings are
read when the worker plan is built (restart the Pi Desk runtime for the worker
profile) and snapshotted per session: a settings change retires a running
per-session executor and the next operation starts one under the new policy.

The Plugins tab is the single source of truth for third-party extension trust. Enabling a package enables its configured resources, including its extensions, and explicitly trusts that code to run in the worker process. Disabling the package prevents its extensions from loading. Standalone extensions follow their enabled state in Pi settings. This is code trust, not process isolation: enabled extension code runs in the worker address space and may access provider credentials and other data available to that process. Seatbelt continues to enforce filesystem restrictions for the worker and its child processes.

Pi Desk's own built-ins and shell-based background tasks remain available. Nested Pi-agent delegation, Fusion Pi children, and attested Pi children remain disabled in strict mode until their credential access can be isolated from their shell tools. Use MCP servers for separately process-isolated integrations, or turn off strict mode if you intentionally accept the broader in-process extension trust boundary.

## Built-in background tasks

Background tasks are shipped and versioned with Pi Desk. A separate
`pi install pi-background-tasks` is not required and a user-installed copy is
never selected over the Pi Desk-bundled implementation. The bundled child environment hook applies Pi Desk's sandbox policy to shell/task
children. Nested Pi-agent children are intentionally refused in strict mode because
their own shell tools would otherwise share access to their credential directory.


Git panel and editor actions initiated by the user must execute through a trusted host-side service outside the agent worker's Seatbelt profile. Do not grant the agent worker broad `.git` metadata access to work around Git UI failures.
