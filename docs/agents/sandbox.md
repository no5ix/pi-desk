# macOS Seatbelt execution boundary

The sandbox core lives in `lib/sandbox/`:

- `seatbelt.ts` compiles a deny-by-default Seatbelt profile.
- `launcher.ts` starts a child through `/usr/bin/sandbox-exec` and never falls back to an ordinary spawn.
- The profile permits reads except the explicit credential/secret paths, permits writes only below the canonical project root and `/tmp/pi`, protects `.env*`, `*.pem`, `*.key` and `.git/hooks/**`, and leaves network access unrestricted.
- Credential deny rules cover both configured paths and their resolved symlink targets. The launcher also resolves the child working directory and rejects a cwd outside the two writable roots.
- Seatbelt is macOS-only. A missing executable, unsupported platform, invalid root or policy compilation error must fail the launch.

## Integration boundary still required

This module is the shared kernel-policy and process-launch primitive; it is not yet the active launcher for Pi Desk sessions or `pi-background-tasks`. The current runtime owns `AgentSession`, extension activation, in-process subagents, supervisor/evaluator work and the background-task EventBus in one long-lived Node process. Sandboxing only background-task children would leave extension tools and in-process subagents outside the boundary; wrapping the entire runtime would also sandbox trusted runtime services and would break Pi's default `~/.pi/agent` persistence/authentication paths.

Do not enable a partial wrapper as if it were the complete security boundary. The remaining integration needs a dedicated SDK worker process, a narrow host-side persistence interface, and credential access that does not expose `auth.json` / `oauth.json` to the worker. The trusted runtime supervisor and Next.js process must remain outside the worker's Seatbelt profile. Once that worker boundary exists, its descendants (including `pi-background-tasks`, subagents and shell processes) inherit the same profile; the existing background-task registry and EventBus bridge should remain the task lifecycle/UI source of truth.

The upstream `pi-background-tasks` registry has an injectable process-spawn seam, but the loaded extension currently constructs that registry internally without exposing the seam. A proper Pi Desk-owned fork or equivalent vendored integration is therefore still required before background-task children can inherit this policy. Do not patch this by globally monkey-patching `child_process.spawn`: that would also capture trusted runtime processes and create an unclear security boundary.

## Security notes

- `/tmp` is never granted as a writable subtree; only `/tmp/pi` is.
- Path authorization is expressed with Seatbelt vnode/subpath rules, not string-prefix checks. The launcher separately checks its initial cwd after resolving symlinks.
- Unrestricted network access means any readable data can still be exfiltrated.
- This policy has not been validated on macOS in this change; run the focused policy test and inspect actual Seatbelt denials before enabling it for agent execution.
