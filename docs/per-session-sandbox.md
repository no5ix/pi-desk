# Per-session Seatbelt security model

Pi Desk does not sandbox the shared runtime. The Pi SDK runtime, in-process extensions, MCP servers, plugins, browser automation, and their generic helper processes run normally under the macOS account that launched Pi Desk. There is no runtime-wide Seatbelt profile or runtime sandbox switch.

On macOS, the runtime starts a separate trusted host-side child launcher process. The launcher itself is also unsandboxed; it is the host-side authority that creates a separate Seatbelt executor for each registered Pi session. Each executor starts from a private, immutable base profile and appends the owning session's security context. The session's workspace and additional writable roots are granted only to that executor. Its shell commands and background-task commands run beneath that session profile; Git broker processes and SSH transport children use narrower profiles derived from the same session context. A child launch without a valid session capability is refused. Nested delegate Pi children remain deliberately disabled on macOS until their credential-bearing agent directory can be isolated from their shell tools; the runtime rejects these launches rather than silently running them without the session boundary.

## Session ownership and profile lifecycle

The session registry owns the workspace, permission settings, foreign roots, executor capability, private temp directory, persistent background-task directory, and process-tree lifecycle. Each session receives write access to only its own agent-dir/background-tasks/sessions/<sessionId> subtree. The shared task-artifact parent is denied, then the exact owning subtree is re-allowed; sibling and unregistered task directories remain content-read- and write-denied (metadata discovery is still allowed). Subagents keep their logical session identity and direct-parent metadata, but host-written rootSessionId metadata routes descendants (A → C → D) to the root worker A's executor while that owner is registered in the runtime. Descendants do not receive independent executor records or independent OS profiles. If a persisted child is reopened after its root worker is no longer registered, it establishes its own executor instead of borrowing a missing or stale owner; explicit host-owned relays such as the supervisor evaluator still fail closed when their owner is unavailable.

The profile is immutable once applied. When a new live session is registered, the registry checks whether its workspace or configured writable roots overlap an existing session's writable roots in either containment direction. Only affected executors are retired by closing their launcher leases; unrelated sessions keep running. The trusted launcher terminates a retired executor and its process tree. The next session operation launches a replacement with a complete snapshot of the now-live sessions' foreign roots. A permissions change follows the same retire-and-relaunch rule.

A session workspace can be nested beneath another session's workspace. The Seatbelt layer grants the session's own roots, denies foreign roots, and re-allows each exact host-validated root owned by that session after those foreign-root denials. Any foreign root nested inside an owned root is denied again. Sensitive-file patterns, Git metadata directories, and shared session storage are denied again after those narrow re-allows. SBPL rule order is security-critical because the last matching rule wins.

## What is and is not isolated

- Session executors and session-owned subprocesses receive OS-enforced filesystem restrictions through macOS Seatbelt.
- Generic runtime integrations do not inherit a session profile. MCP stdio servers are launched directly by the runtime; plugins and in-process extensions run in the runtime address space; browser automation and integration helpers retain normal host access.
- Runtime integrations are trusted code. They can access files and credentials available to the macOS account. Do not configure an untrusted MCP server, plugin, or browser helper and expect Seatbelt to contain it.
- This applies to integrations launched by the shared runtime. macOS Seatbelt restrictions are inherited and cannot be relaxed: if a session-owned command or nested Pi child launches its own helper, that descendant remains under the owning session profile. Global MCP/plugin/browser services should therefore be hosted by the shared runtime.
- Ordinary project files and other sessions' workspaces remain readable unless an explicit read-deny rule applies; persistent task artifact contents are private to their owning session. This is not general project confidentiality.
- Network access is unrestricted. Data that a session can read, or a trusted runtime integration can access, may be transmitted externally.
- Read-only evaluator and chat restrictions are application/tool policy, not separate OS security principals.
- The trusted launcher, session registry, Git broker, and host-side credential broker are part of the trusted computing base.

## Filesystem policy

Each session automatically receives write access to its own workspace. Settings → Permissions adds only session-scoped writable roots and additional denied-read paths. There are no runtime-wide writable-path exceptions. Built-in sensitive-read protections cover credential stores, the Pi agent's credential files, and .env content. Write protections cover .env, .env.*, *.pem, *.key, and .git/** inside writable project roots.

Every executor receives a private HOME/temporary area under the host-owned scratch root. Workspaces and configured writable roots cannot overlap the shared scratch root, per-session temp parent, reserved host scratch directories, or any configured custom host scratch root. The profile denies those roots and reopens only the owning session's private temp directory. The Pi agent directory must remain outside host-owned scratch. Host-owned child-profile, Git-hook, broker-copy, delegated-agent, and child-launcher socket paths are separately protected: a workspace or configured writable root that overlaps one is rejected, and the final session profile denies writes to those paths after all workspace grants. The session executor cannot connect to or modify the child-launcher socket; only the Git broker receives data-write access to that exact socket for authenticated transport. Session A cannot write to session B's workspace or scratch area. Shared Pi agent state is not an ambient writable root for session executors. The only persistent agent-dir write grant is the owning session's background-task subtree. Credential broker copies and delegated-agent material are denied to session executors.

## Git and process lifecycle

Session Git operations remain host-mediated. The launcher validates each request against the owning session capability and roots, applies the fixed Git command policy, and uses the session-scoped Git transport capability. Git push policy hooks remain host-created and immutable to the session. The Git command and hook environment never receives the global launcher token; the SSH relay accepts only the owning session capability, validates the working directory and GitHub SSH argument grammar, and uses a read-only transport-script snapshot from the protected host Git-hook directory. The host launcher then starts the actual SSH client under a separate, narrower Seatbelt profile: it cannot read or write session workspaces, other sessions' scratch, Git/launcher sockets, or Pi agent state; its host-user data access is limited to the exact host `known_hosts` file and exact SSH-agent socket, while its HOME/TMPDIR point to its own session temp directory; ordinary system files needed by OpenSSH remain readable. The SSH child receives a private session `HOME`, no launcher token or session capability, and may execute only `/usr/bin/ssh`. OS-gated inspection commands such as ps and top are also mediated by the launcher with a fixed read-only argument grammar.

The launcher tracks session executors and their descendants. Releasing a session, changing its policy, or retiring an overlapping profile closes the executor lease and terminates its process tree. Generic runtime integration processes are managed by their owning runtime integration and are not enrolled in the session executor lifecycle.

## Credentials

The runtime's credential snapshot is still passed through a private file descriptor and the broker copies remain owner-only. This keeps credentials out of ordinary child environments and gives the runtime's model/config consumers a consistent brokered view. It is not an OS confidentiality boundary around the unsandboxed runtime: trusted in-process code and unsandboxed integrations have the host account's normal file permissions.

## Focused verification

Run the focused sandbox and ownership tests on macOS from an unsandboxed test process:

- lib/sandbox/runtime-strict-boot.test.mjs verifies that the runtime starts unsandboxed while the sibling session launcher becomes ready and credential broker copies are created.
- lib/sandbox/child-launcher.test.mjs verifies that generic runtime children execute normally, unauthenticated launcher requests are refused, and session-owned subprocesses use their session profiles.
- lib/sandbox/session-executor-registry.test.mjs covers session registration, capability lifecycle, and retirement when overlapping sessions register.
- lib/sandbox/session-executor.test.mjs exercises the nested-workspace rule ordering through real sandbox-exec.

A test running under an enclosing Seatbelt container may be unable to spawn sandbox-exec with Operation not permitted; report that as an environment restriction, not as proof of success or a code defect.
