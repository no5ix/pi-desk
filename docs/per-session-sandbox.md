# Per-session sandbox security model

The strict macOS sandbox has two distinct layers. The shared Pi runtime worker profile grants **no project/worktree write roots**. A trusted host child launcher creates a separate, host-owned Seatbelt profile for each root worker session; the effective executor policy is the shared base profile plus that session's appended policy layer. Only the session's own workspace and its configured writable roots are granted, while the workspaces and configured writable roots of other live sessions are denied.

The profile is immutable once applied. When a new live session is registered, the registry checks whether its workspace or configured writable roots overlap an existing session's writable roots in either containment direction. Only affected executors are retired by closing their launcher leases; unrelated sessions keep running. The trusted launcher stops a retired executor and its process tree. The next sandboxed operation lazily starts a replacement with a complete snapshot of the now-live sessions' foreign roots. This can interrupt an in-flight shell command when an overlapping session is opened; that is intentional rather than allowing a stale profile to remain active. A settings change follows the same retire-and-relaunch rule.

## Nested workspaces and rule order

A session workspace can be nested beneath another session's workspace. The Seatbelt layer first grants the session's roots, then denies foreign roots. It re-allows only the exact host-validated workspace after those foreign-root denials, so the nested session can write its own checkout without gaining write access to its foreign parent's siblings. Sensitive-file patterns, Git metadata directories and pointer files, and shared session storage are denied again after that narrow re-allow. SBPL rule order is security-critical because the last matching rule wins.

The OS-level regression test for this case is in `lib/sandbox/session-executor.test.mjs`. It must run on macOS outside an enclosing sandbox to prove Seatbelt enforcement; a fake launcher or string/order assertion is not equivalent evidence.

## Subagents and scratch identity

A subagent keeps its own logical Pi session and direct-parent metadata. Its sandbox ownership is different: host-written `rootSessionId` metadata routes direct and nested descendants (A → C → D) to the root worker A's executor, including after resume. C and D do not receive independent executor records or independent OS profiles. Invalid ownership metadata fails closed rather than creating a fresh executor.

Consequently, shell commands issued by a subagent use the root executor's private `HOME`, `TMPDIR`, `TMP`, and `TEMP` directory. This scratch area is private to the root worker executor, not a per-subagent confidentiality boundary. Logical session identity and sandbox ownership must not be conflated: the child session ID identifies the conversation, while `rootSessionId` selects the executor owner.

## What this boundary does and does not guarantee

- Seatbelt enforces filesystem write restrictions for the executor and its descendants at the OS level.
- Ordinary project files and other sessions' workspaces remain readable unless an explicit read-deny rule applies. This is write isolation, not project confidentiality.
- Network access is unrestricted. Data that a worker can read may be transmitted externally.
- Read-only evaluator and chat restrictions are also enforced by application/tool policy; they are not separate OS security principals.
- Extensions and MCP server code loaded in the worker process are trusted code running inside that process. The sandbox constrains their process, but the design does not isolate hostile in-process code from the worker's own authority.
- The broker and host launcher are trusted components. Their validation and capabilities are part of the trusted computing base.

## Focused verification

Run the focused sandbox and ownership tests on macOS from an unsandboxed test process. In particular, `lib/sandbox/session-executor-registry.test.mjs` covers retirement when a late session registers, and `lib/sandbox/session-executor.test.mjs` exercises the nested-workspace rule ordering through real `sandbox-exec`. Tests run under an enclosing Pi sandbox may fail to spawn `sandbox-exec` with `Operation not permitted`; report that as an environment restriction, not as proof of either success or a code defect. Fake launcher tests prove routing and lifecycle only, not OS enforcement.
