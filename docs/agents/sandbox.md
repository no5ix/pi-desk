# Sandbox — one macOS Seatbelt boundary per Pi conversation

The Pi SDK runtime process is a **trusted host process**: it runs with normal macOS
user permissions, and so does everything it starts — MCP stdio servers, plugins,
in-process extensions, browsers (Playwright / Chrome DevTools MCP), delegated Pi
children (`bg_delegate`, Fusion, attested runs), and every ordinary subprocess.
**There is no runtime sandbox**: no `PI_DESK_SANDBOX`, no worker Seatbelt profile, no
credential broker fd, no HOME/TMPDIR remapping, no self-verification gate. The runtime
is the process that *starts* sandboxes; it is never inside one.

The OS boundary is the **per-session executor**: every model-controlled filesystem
operation of a conversation runs in a `sandbox-exec`-wrapped Node process owned by that
conversation, launched by the trusted child launcher (`bin/child-launcher.mjs`). macOS
Seatbelt restrictions accumulate through **process inheritance**, so the launcher must
be unsandboxed to hand each session its own profile: a launcher that was itself
sandboxed could only ever narrow what its parent allowed. The checks in TypeScript are
diagnostics that name a denial early; the OS is the only enforcement. There is no
second sandbox system and no per-tool permission layer.

```text
Pi Desk host (unsandboxed)
└── Pi SDK runtime worker (unsandboxed)      ← MCP, plugins, browsers, Pi children
    └── trusted child launcher (unsandboxed) ← the ONLY process that invokes sandbox-exec
        ├── Session A executor (Seatbelt A)  → its shell, tools, task children inherit A
        └── Session B executor (Seatbelt B)  → its shell, tools, task children inherit B
```

## Modes and fail-closed rules

- The policy is Settings → Permissions (`~/.pi/agent/pi-desk-permissions.json`,
  `mode: strict | off`, default **strict**). This is the *per-session* switch; the
  runtime has no mode of its own.
- `bin/runtime.mjs` (every start path: `start`/`--foreground`, the login service
  `scripts/runtime-service-entry.mjs`) spawns the worker as a plain process and, when
  the per-session policy is strict and the platform supports it, also starts the
  trusted child launcher as a sibling (see `spawnRuntimeWorker` →
  `initializeSessionSandbox` in `lib/sandbox/launch.mjs`).
- macOS only: on another platform there is no launcher and sessions run without the
  OS layer — the launcher banner says so in one line, and the task/Resources pages
  report the unavailable state honestly.
- A session whose executor cannot be launched **fails the operation** (tool call,
  background task, shell): there is never an unsandboxed local fallback for a
  sandboxed session. The launcher refuses to start when its base profile cannot be
  built (fail closed at boot, before any session runs).

## The policy (generated profiles, never hand-written)

`normalizePolicy` (`lib/sandbox/core.mjs`) canonicalizes every path (macOS `/tmp` **is**
`/private/tmp`; `isPathInside` is boundary-aware, `/tmp/pi-sibling` is not inside `/tmp/pi`)
and refuses a workspace inside a sensitive-read denial. `buildSeatbeltProfile`
(`lib/sandbox/seatbelt.mjs`) emits `(version 1)`, `deny file-write*` with a named
`allow file-write*` list, `deny file-read-data` over sensitive files, the pty allowances
(`/dev/ptmx`, `/dev/ttys…`) for terminal children, and path-anchored regex allowances for
same-directory sidecars. SBPL regexes are plain quoted strings — `#"…"` raw strings are
not accepted by the profile grammar, and the double-escaped `\\.sqlite` (regex `\\.`)
silently stops matching.

Two generated layers, composed by the launcher per session:

- **Session base profile** (`buildSessionBaseProfile` in `lib/sandbox/launch.mjs`,
  `session-base.sb`): the agent-state baseline — named writable subpaths of the agent
  dir (`sessions/`, `chats/`, `background-tasks/`, `scheduled-tasks/`, `pi-web/`, and
  the listed state files with their atomic-temp regexes), the named in-process
  extension stores under the **host** HOME (`HOME_EXTENSION_STORES`:
  `~/.context-mode`, `~/.peekaboo`, `~/Library/Application Support/Peekaboo` — the
  HOME Sentinel-approved Bash receives), the credential read denials, the sensitive
  writes, the host-profile-dir and Git-execution denials. It grants **no project-root
  writes at all** and is syntax-gated with `sandbox-exec -f … /usr/bin/true` before the
  launcher binds its socket.
- **Session layer** (`buildSessionSeatbeltLayer` in `lib/sandbox/session-context.mjs`):
  the one place a workspace becomes writable — the owning session's workspace, its
  configured `writableRoots`, its private temp dir — with foreign-session writes
  re-denied last, the shared `~/.pi/agent/sessions` tree write-denied, and the project
  deny set (`.env`, `.env.*`, `*.pem`, `*.key`, `.git/**`).

  **The sandboxed HOME is a second HOME.** The launcher spawns the session executor
  with `HOME = <scratch>/home` (`SANDBOX_SCRATCH_HOME_NAME` under
  `sandboxScratchRoot`), created host-side at 0700, because the profile never makes
  the host HOME writable. An in-process extension (the plugin worker inside the
  executor) resolves its store through that HOME, so the layer — which revokes the
  whole shared scratch — re-asserts **only** the named stores under it
  (`opts.homeExtensionStores`, built by `homeExtensionStorePaths(scratchHome)`;
  a store outside `/tmp/pi` throws, so the option can never widen the profile).
  Order is load-bearing: base grant → scratch revocation → store re-assertion
  (SBPL is last-match-wins). Without the re-assertion every session start logged
  `hooks: store failed: EPERM: operation not permitted, mkdir
  '<scratch>/home/.context-mode'` while the real-home store stayed writable —
  pinned by `lib/sandbox/seatbelt-proof.test.mjs` and step 10 of
  `lib/sandbox/child-launcher.test.mjs`.

- **Writes**: a session writes its workspace, its session temp dir
  (`/tmp/pi/sessions/<id>`, 0700, owner-checked), the Settings `writableRoots`, the
  named agent-dir state paths, and the named extension stores under its HOME
  (the host HOME in approved Bash, `<scratch>/home` in the executor and its plugin
  worker). **The shared scratch root `/tmp/pi` is never a writable
  root** (SBPL `(subpath X)` is a string prefix — `(subpath /tmp/pi)` reaches
  `/tmp/pi-sibling-*`). `pi-web/allowed-roots.json` and `PI_DESK_SANDBOX_PROJECTS` do
  not expand the write set.
- **Reads**: broad by design, except the sensitive set — `~/.ssh`, `~/.aws`, `~/.gnupg`,
  `~/.netrc`, `~/.git-credentials`, `~/.pypirc`, `~/.gem/credentials`, `~/.vault-token`,
  `~/.password-store`, `~/.config/gcloud`, `~/.npmrc`, `~/.docker`, `~/.azure`, `~/.kube`,
  `~/Library/Keychains`, `~/.terraform.d/credentials.tfrc.json`, `~/.config/gh`, the
  read-model completion stores (`~/.config/git/credentials`, `~/.dockercfg`,
  `~/.config/containers`, `~/.config/npm`, `~/.config/configstore`, `~/.config/aws-sso`,
  `~/.aws-sso`, `~/.boto`, `~/.gsutil`, `~/.oci`, `~/.bluemix`, `~/.config/openstack`,
  `~/.config/doctl`, `~/.config/azure`, `~/.config/pypoetry`, `~/.subversion/auth`,
  `~/.acme.sh`, `~/.copilot`, `~/.op`, `~/.lastpass`, `~/.huggingface`,
  `~/.cache/huggingface`, `~/.android/adbkey`, `~/.m2/settings-security.xml`) — plus the
  agent dir's `auth.json`, `oauth.json`, `models.json`, `mcp.json`, `mcp-auth.json`.
  **Content-only enforcement** (`file-read-data`): stat/list metadata of a store stays
  visible (SDKs lstat credential paths during model discovery; `ls ~/.ssh` is ordinary)
  — the bytes are EPERM. `.env`/`.env.*` **contents** are denied recursively by path
  regex. `*.pem`/`*.key` are deliberately NOT read-denied by name (overwhelmingly public
  material). The kernel matches the **resolved** path, so a symlink pointing at
  `~/.ssh/id_rsa` lands on the denial (pinned by the seatbelt-proof symlink probes).
  Reads across workspaces and session temp dirs remain open by design; the sandbox is a
  **write-boundary and credential-read** boundary, not a confidentiality boundary.
- **Network is unrestricted** (documented exfiltration surface); the read denials keep
  the worst paths out of reach.
- **OS-gated inspection binaries (`ps`, `top`) run host-mediated.** macOS refuses
  `execve` of entitlement-gated system binaries from **any** sandboxed process
  (AMFI EPERM — measured; no Seatbelt profile widens platform policy). The session's
  `PATH` shims (`bin/ps`, `bin/top`) route those invocations to the per-session broker
  socket: the bearer gates the request, `lib/sandbox/inspect-command-policy.mjs`
  validates the fixed binary and a strict **read-only** argument grammar, the launcher
  spawns the fixed absolute binary with a byte cap and timeout, one command per
  connection. This is not a command allowlist: the session shell executes every command
  the OS permits inside its profile; only the two OS-gated binaries are brokered,
  exactly as Git is.

## Credentials

With no runtime sandbox, credentials need no broker: the runtime reads the real
`auth.json`/`models.json`/`mcp.json` through the SDK, and MCP servers, plugins, and Pi
children run as ordinary host processes with the user's own credentials — exactly the
unsandboxed pi CLI model. `lib/model-runtime.ts` builds plain `ModelRuntime`s; MCP
config reads (`lib/mcp-config-read.ts`, `lib/mcp-host.ts`) read the real agent-dir
files. The child environment hygiene that remains is the **coordinate strip**:
`lib/sandbox/launch.mjs:stripRuntimeCoordinates` and
`packages/pi-background-tasks/src/core/host-env.ts:stripRuntimeCoordinates`
(`hostChildEnv`/`hostPiChildEnv`, mirrored in `dist`) remove the app's Pi runtime
coordinates (`PI_RUNTIME_TOKEN`, `PI_RUNTIME_ENDPOINT_FILE`,
`PI_DESK_CHILD_LAUNCH_SOCKET`, the Git-bearer keys, …) from every extension-spawned
child — a bg task child must not inherit the runtime's socket and token, and a delegate
Pi child must not point back at its own parent runtime. Provider credentials in the
worker's *inherited* environment are stripped by `workerSafeEnvironment`
(`bin/runtime.mjs`); the runtime reads credential files through the SDK, not env.

Enabled in-process extensions are trusted by the operator through their enabled state
(Plugins tab): they execute in the runtime address space and can access provider
credentials — code trust, not process isolation. MCP stdio servers are the same trust
class: an enabled server is an explicitly trusted operator choice and now runs as a
normal child of the runtime with only its declared environment
(`lib/mcp-transport.ts`). Nested Pi delegation (`bg_delegate`, Fusion, attested runs)
is available again: its children are normal host processes.

## Children

- **Runtime children** (MCP, plugins, browsers, delegate/Fusion/attested Pi children,
  policy-off background tasks): spawned directly by the runtime with the sanitized
  environment; no OS profile.
- **Session children** (a sandboxed session's `bash`, its `bg_run`/`bg_delegate` task
  children, its tool relay operations): routed through the trusted launcher under the
  owning session's immutable profile. `sandboxTaskChildSpawn`
  (`lib/sandbox/launch.mjs`) sends a token-authenticated request over the launcher's
  mode-0600 Unix socket; the launcher token and session capability travel over a
  private one-shot fd, never in the environment. The launcher validates the canonical
  cwd against the session's registered roots, builds the private temp environment
  (HOME/TMPDIR/npm/XDG caches inside the session temp dir), re-arms the session's Git
  and inspect broker PATH shims, and kills the child process group when its client
  disconnects, the worker exits, or the launcher shuts down. A request **without** a
  valid session capability is refused — the launcher serves registered sessions only.
- **MCP trust boundary:** an MCP server whose config is enabled is treated as
  explicitly trusted by the operator, like an enabled plugin. Its stdio transport
  receives the host-sanitized base environment (`sanitizeProjectCommandEnvironment`)
  plus exactly the variables its config declares, and runs unsandboxed. Project-scoped
  MCP entries still require the existing project-trust approval.

The background-tasks extension is **vendored** (`packages/pi-background-tasks`, a
`file:` dependency; ISC, full TS source shipped): `src/core/host-env.ts` (+ compiled
`dist`) exposes `hostChildEnv`/`hostPiChildEnv`, and `registry.ts`,
`fusion/pi-child.ts`, `delegate/launch.ts`, `attested-pi-run.ts` build every child env
through it. Patch both `src` and `dist` when touching the seam — the runtime loads
`dist`. **Loading path, pinned:** the SDK resolves the `npm:pi-background-tasks`
settings entry in the agent-dir npm store
(`~/.pi/agent/npm/node_modules/pi-background-tasks`) — the store entry must be a
symlink to `packages/pi-background-tasks`, and a plugin update through the app replaces
the symlink, after which the env hygiene silently stops running.

## Gate tests — never weaken these

- `lib/sandbox/seatbelt-proof.test.mjs` is the **session OS-enforcement gate**: it
  spawns real `sandbox-exec` processes on the session base + layer and asserts
  write-inside / write-outside / child-inherit / sensitive-read-denial / scratch-sibling
  behavior.
- `lib/sandbox/child-launcher.test.mjs` is the **launcher OS-enforcement gate**: real
  executors, real task children under real profiles, the Git broker, refusals (no
  capability, foreign capability, bad token).
- `lib/sandbox/sandbox.test.mjs` pins the pure logic: canonicalization and boundary
  math, the root cap, sensitive reads, profile shape, child-launch client routing, and
  the coordinate-strip contract.

## Files

`lib/sandbox/core.mjs` (policy, paths, sensitive sets, permission settings) ·
`lib/sandbox/seatbelt.mjs` (SBPL) · `lib/sandbox/launch.mjs`
(`initializeSessionSandbox`, `buildSessionBaseProfile`, `sessionChildEnv`,
`sandboxTaskChildSpawn`, `createSandboxedBashOperations`, `stripRuntimeCoordinates`) ·
`lib/sandbox/child-launch-client.mjs` ·
`lib/sandbox/session-protocol.mjs`, `lib/sandbox/session-context.mjs`,
`lib/sandbox/session-executor-registry.mjs`, `lib/sandbox/session-tools.ts`
(per-session relay), `lib/sandbox/vendor/session-tools.bundle.mjs` (vendored pi tool
graph; `npm run session-tools`), `bin/session-executor.mjs`,
`scripts/build-session-tools.mjs` ·
`lib/sandbox/seatbelt-proof.test.mjs`, `lib/sandbox/child-launcher.test.mjs`,
`lib/sandbox/sandbox.test.mjs` ·
`bin/runtime.mjs` (`spawnRuntimeWorker`: plain worker + launcher start, status line) ·
`bin/child-launcher.mjs` (session-only launcher) · `runtime/start.mjs` (runtime
bootstrap — no sandbox seams) · `scripts/runtime-service-entry.mjs` ·
`lib/mcp-transport.ts` (plain stdio, sanitized env) · `lib/rpc-manager.ts` (session
registration, strict-policy gate) · `lib/subagent-runtime.ts` (ownership, worktrees) ·
`packages/pi-background-tasks/src/core/host-env.ts` + the spawn sites (vendored).

## Per-session executors

Every model-controlled filesystem operation of a sandboxed session runs in a
**per-session executor**: a lightweight `sandbox-exec`-wrapped Node process, not a Pi
SDK runtime. The runtime-side registry (`lib/sandbox/session-executor-registry.mjs`)
maps a host-owned session id to exactly one executor, launched lazily on the first
operation through the trusted child launcher (`type: "executor"`), which rebuilds the
immutable session context host-side from the host-registered session workspace and
permission snapshot. Model-supplied roots, profile paths, and temp paths are never
accepted. The effective policy is the session **base profile** (no project-root
writes, credential denials, profile-dir and Git-exec denials) plus that session's
Seatbelt **layer**, written as a per-generation file inside a host-owned 0700 directory
the session can neither read nor write, and applied with `sandbox-exec -f`.

`sessionSandboxActive()` is the runtime-side liveness test: macOS + a live launcher
(socket + token present). The strict policy choice is applied at session registration
(`lib/rpc-manager.ts`): with `mode: off` no executor is registered and the session
runs with the runtime's normal permissions.

- **Immutable context** (`lib/sandbox/session-context.mjs`): the canonicalized workspace,
  Settings `writableRoots` / `denyRead`, a private temp dir `/tmp/pi/sessions/<id>` (0700,
  owner-checked, the process `TMPDIR`), write denials for every **foreign** session root
  (the base child profile allows no project roots; the session layer grants only the owning
  session's roots and re-denies foreign roots last — defense in depth for a foreign workspace
  nested inside an allowed root — while reads remain open by design). A foreign root that
  **encloses** one of the session's own roots (Session B's workspace inside Session A's) is denied
  *before* the allowances instead, because last-match-wins would otherwise let the parent's denial
  swallow that root and leave the inner session unable to write its own workspace; both directions
  are pinned by `lib/sandbox/session-context.test.mjs` and `lib/sandbox/nested-workspace.test.mjs`),
  a write-only denial for the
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
- **Ownership**: a worker session owns its executor; subagents — **including nested
  subagents** — and the supervisor evaluator resolve to their **root worker** session
  and share its OS permissions. The host writes the resolved root into the subagent
  metadata's `rootSessionId` at spawn (`lib/subagent-runtime.ts`), so a resumed nested
  child lands on the same executor the spawn used. A metadata entry that exists but
  fails validation relays to no executor and registers no record (fail closed). Forks
  and independent sessions own their own executors. Subagents share the root worker's
  scratch (`/tmp/pi/sessions/<root>`) on purpose: the scratch is the worker session's
  shared writable workspace, **not an identity or confidentiality boundary**. Chat
  workspace sessions are outside the relay.
- **Subagent worktrees**: `git worktree add/remove` mutates the repository's common
  `.git` directory and therefore does not run inside the session executor. The runtime
  requests only the fixed create/remove operations over its authenticated session
  capability; the launcher derives the repository from that session's registered
  workspace, restricts generated names and removal paths to the managed
  `<repo>-worktrees` directory, and runs Git outside Seatbelt. The resulting checkout is
  added to the owning session's writable-root snapshot. No session receives general
  `.git` write permission.
- **Git command broker**: the session executor prepends the trusted `bin/git` shim to
  Bash's PATH, and the hosted plugin worker is armed with the same shim directory and
  broker coordinates at `plugins.init` (`armGitBrokerForPluginWorker` in
  `bin/session-executor.mjs`) — a shell spawned by an extension (`ctx_execute`, a codemode
  script) is the session's shell too, and with a chat-only tool preset it is the only shell
  the conversation has; an executor that armed only the Bash op left that session class with
  no Git at all (stat/exec of `/usr/bin/git` EPERM, no shim on PATH — pinned by the plugin
  worker cases in `lib/sandbox/session-executor.test.mjs`).
  The shim sends argv, cwd and the session's bearer token over a private,
  generation-specific Unix socket inside that session's 0700 scratch directory. The
  host validates the request in `bin/child-launcher.mjs` and runs the real Git binary
  under a separate per-session Seatbelt profile. SSH transport spawned by that broker
  carries the host-issued session capability back to the launcher, validated against
  that session's registered workspace.
  - **Reachability is not ownership.** There is no SBPL operation over a Unix socket
    connect, every session runs as this uid, and `/tmp/pi/sessions` is listable by
    design — so the barrier is the per-generation bearer token (`gitToken`,
    `lib/sandbox/git-broker-auth.mjs`) required on every command; a missing, mismatched,
    stale-generation, or foreign session's token is refused before any Git process
    starts, and the launcher integration test proves a refused frame spawns nothing.
  - **The bearer's visibility, stated exactly.** The token is readable to any command
    running inside the owning session (its Bash children carry it for the shim, and so do
    the plugin worker and its shell children once the worker is initialized — the same
    capability, the same session); it is
    kept out of every response frame, the runtime registry, and every file. What keeps a
    *foreign* session from taking it is OS process-env privacy, not Seatbelt: measured on
    macOS, `KERN_PROCARGS2` (what `ps eww` uses) redacts argv/env for every pid,
    same-uid included. If a future macOS exposes cross-process env again, the fix is OS
    peer credentials on the broker — never a relaxation of this sentence.
    The session profile denies writes to the entire `.git` directory and denies direct
    execution of Git binaries/helpers; only the brokered Git process receives a scoped
    write allowance for the host-verified common Git directory.
- **Git command policy**: ordinary built-in Git commands are available through the
  broker. Repository redirection options, aliases/external subcommands, unsafe config,
  low-level ref/object maintenance, direct `send-pack`/`fast-import`, force pushes and
  refspecs, remote deletion, force branch/tag rewrites, reflog destruction, host-owned
  worktree mutations, command-executing modes, and `--no-verify` are rejected. The host
  forces the read-only `pre-push` hook path. **The hook is not the non-fast-forward
  enforcement point** (Git 2.54 feeds plain non-fast-forward pushes an empty stdin): the
  broker gates that shape itself — `describePushUpdates` (`lib/sandbox/git-command-policy.mjs`)
  names the remote ref and `lib/sandbox/git-push-preflight.mjs` resolves local commit,
  remote tip and ancestry, answering with the hook's own sentence before Git starts. A
  shape it cannot name runs unchanged: the gate blocks on evidence, never on a guess.
- **Lifecycle**: policy material is a snapshot taken at registration; a
  workspace/settings change retires the running executor (with temp cleanup) and the
  next operation launches a new one under the new immutable policy. Wrapper destroy
  releases its executor; runtime shutdown calls `releaseAll()` as a backstop; the
  launcher sweeps an empty `/tmp/pi/sessions` root on exit. Retirement has exactly one
  RPC-side owner: the registry's single long-lived connection declares `lease: true` in
  its `hello`; a non-lease RPC close never retires a live executor. Pinned by
  `lib/sandbox/session-executor-lifecycle.test.mjs`.

Gate tests: `lib/sandbox/session-executor.test.mjs` (real `sandbox-exec` isolation,
live executor RPC), `lib/sandbox/session-executor-lifecycle.test.mjs`,
`lib/sandbox/session-executor-registry.test.mjs`, `lib/sandbox/session-context.test.mjs`,
`lib/sandbox/session-tools.test.mjs`, `lib/sandbox/git-command-policy.test.mjs`,
`lib/sandbox/git-broker-auth.test.mjs`, `lib/sandbox/git-push-preflight.test.mjs`, and
the Git broker integration in `lib/sandbox/child-launcher.test.mjs`.

**Running these from inside a session sandbox.** The OS-enforcement gate tests spawn
`sandbox-exec` and exec Git binaries directly, both denied inside a session profile, and
several fixtures write under the shared `/tmp/pi` root. They must run from an
unsandboxed macOS process. The pure policy and registry suites
(`git-command-policy`, `git-push-preflight`'s fake-Git cases, `git-broker-auth`,
`session-executor-registry`, `session-tools`, `git-transport-policy`) do run anywhere.

### Observability: the Resource dashboard reads this tree, read-only

Display-only consumer; it changes no launch, lease, rotation, or cleanup semantics:
the executor answers a bounded read-only `status` RPC op (never a lease claim); the
launcher answers a `launcher-status` frame (self-counters, executor bookkeeping,
tracked children with `ps -p` counters for pids it names itself); the registry's
`summarize()` carries session state, generation, pid. The runtime exposes all three as
the single bounded `runtime.processes` method. The answer carries **no** token, socket
path, profile path, temp dir, command line, or profile content
(`lib/resource-monitor/process-tree.test.mjs` greps the payload for those shapes, and
the web builder never claims Seatbelt on a platform that does not have it).

## Pi Desk Permissions settings

`~/.pi/agent/pi-desk-permissions.json`, edited by Settings → **Permissions**:

- `mode`: `off` or `strict` — the **per-session** switch. Default **strict**: a file
  with no `mode` (or a legacy file) defaults to sandboxed; removing the runtime sandbox
  must never silently leave sessions unrestricted.
- `writableRoots`: additional writable directories. The session's own workspace is
  granted separately to its executor and is not stored here.
- `denyRead`: additional paths denied by the Seatbelt profile.
- A legacy `runtimeWritableRoots` key is dropped on read (the runtime is unsandboxed;
  the field is gone) and rewritten away on the next save.

The `/tmp/pi` scratch boundary and built-in credential read protections are not removed
by ordinary writable-path settings. Network access and shell execution remain allowed;
session children inherit the OS sandbox, runtime children do not have one. Permission
settings are snapshotted per session: a settings change retires a running per-session
executor and the next operation starts one under the new policy.

The Plugins tab is the single source of truth for third-party extension trust, and MCP
server enablement is the same class of trust: enabled code runs with normal macOS
permissions in the runtime's tree. This is code trust, not process isolation — the OS
boundary applies to conversations, not to the runtime's integrations.

Git panel and editor actions initiated by the user execute through the trusted
host-side services. Do not grant a session executor broad `.git` metadata access to work
around Git UI failures.

## No-Sentinel host capability mode

The repository-owned `pi-desk-conf.json` setting `security.sentinelEnabled` is the single feature gate for Sentinel approval and Pi Desk's managed Context Mode/background-task integrations. It defaults to `false`.

When false, the per-session Seatbelt executor and plugin worker remain active. Ordinary filesystem and Bash tools continue through the executor; commands the Sentinel analyzer would previously have escalated still run only inside Seatbelt and are never silently moved to the host. Ordinary user-managed Context Mode and pi-background-tasks plugins retain their normal Settings/plugin-worker loading path.

Strict-sandbox sessions additionally receive explicit `host_bash`, `host_write`, and `host_edit` tools. These run outside Seatbelt only when the agent deliberately calls them. The structured `host_write`/`host_edit` tools reject credential stores, Pi agent data, Git metadata, hard-linked files, and another live session's workspace. `host_bash` is unrestricted user-level shell access and is not constrained by those structured file-tool checks. Ordinary sandbox-writable paths should continue to use the ordinary tools.

Set `security.sentinelEnabled` to `true` to restore the retained Sentinel approval flow and the Pi Desk-managed Context Mode and background-task integrations. Restart the runtime after changing the setting so every session and the module-level subagent controller use the same configuration snapshot. The gate does not disable the per-session executor or plugin-worker process.