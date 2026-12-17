# macOS Seatbelt execution boundary

The sandbox core lives in `lib/sandbox/`:

- `seatbelt.ts` compiles a deny-by-default Seatbelt profile.
- `launcher.ts` starts a child through `/usr/bin/sandbox-exec` and never falls back to an ordinary spawn.
- The profile permits reads except the explicit credential/secret paths, permits writes only below the canonical project root and `/tmp/pi`, protects `.env*`, `*.pem`, `*.key` and `.git/hooks/**`, and leaves network access unrestricted.
- Credential deny rules cover both configured paths and their resolved symlink targets. The launcher resolves the child working directory and rejects a cwd outside the two writable roots.
- Sandboxed child environments strip common credential variables and credential-agent sockets before launch.
- The profile does not grant broad Mach lookup / XPC access, reducing the ability to ask trusted host services to access files on the child's behalf. Commands that depend on Launch Services or Apple Events may therefore be unavailable.
- Seatbelt is macOS-only. A missing executable, unsupported platform, invalid root or policy compilation error must fail the launch.

## Background-task child integration

The upstream `pi-background-tasks` registry already accepts a `spawn` injection. Pi Desk builds an app-owned runtime fork from the pinned dependency into `node_modules/.cache/pi-background-tasks-sandbox` during `postinstall` (`scripts/patch-background-tasks-sandbox.mjs`). It patches only the extension's registry construction to inject `spawnSeatbelted`; the upstream task registry, EventBus, task lifecycle, telemetry, UI and runtime modules are copied intact. The installed dependency and pnpm content-addressed store are never modified.

Enable it by setting:

```sh
PI_WEB_SANDBOX_BACKGROUND_TASKS=1
```

When enabled:

- The bundled, patched Pi Desk dependency is selected instead of a user-installed copy, and deduplication keeps that bundled activation.
- Every child launched through the background-task registry's shared spawn seam inherits the same Seatbelt policy, including shell tasks, delegates and child Pi processes.
- The feature fails closed on non-macOS platforms, if the bundled package is missing, if the expected patch is absent, or if a task has no explicit cwd.
- The fork is pinned to `pi-background-tasks@2.6.10`. Review the upstream changes and update the fork script's version/anchor together when upgrading the dependency.

Child Pi processes are denied access to `~/.pi/agent/auth.json` and `oauth.json`, and credential-like environment variables are stripped. Therefore background tasks that require the host's OAuth credentials are expected to fail until a credential broker is implemented. Do not weaken the deny rules or pass credentials through the environment to work around this.

## Integration boundary still required

This change now enforces Seatbelt for background-task registry children when the opt-in flag is enabled. It does **not** yet sandbox the primary Pi SDK session, extension tools executing in-process, or the built-in in-process subagent sessions. The current runtime owns `AgentSession`, extension activation, in-process subagents, supervisor/evaluator work and the background-task EventBus in one long-lived Node process. Applying Seatbelt to that process would also sandbox trusted runtime services and would break Pi's default `~/.pi/agent` persistence/authentication paths.

Do not enable a partial wrapper as if it were the complete agent security boundary. The remaining integration needs a dedicated SDK worker process, a narrow host-side persistence interface, and credential access that does not expose `auth.json` / `oauth.json` to the worker. The trusted runtime supervisor and Next.js process must remain outside the worker's Seatbelt profile. The existing background-task registry and EventBus bridge remain the task lifecycle/UI source of truth.

## Security notes

- `/tmp` is never granted as a writable subtree; only `/tmp/pi` is.
- Path authorization is expressed with Seatbelt vnode/subpath rules, not string-prefix checks. The launcher separately checks its initial cwd after resolving symlinks.
- Unrestricted network access means any readable data can still be exfiltrated. The profile intentionally does not grant broad Mach lookup, Apple Events or Launch Services access; browser/native helpers that require those services need an explicit, reviewed policy exception.
- The policy has not been validated on macOS in this change; run the focused policy test and inspect actual Seatbelt denials before enabling it for agent execution.
