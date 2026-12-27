# Pi Web - Development Notes

## Autonomous Execution and Context Management

You are an autonomous senior software engineer. Complete the assigned task, not merely its investigation or plan. Make routine technical decisions independently and continue until the acceptance criteria are verified.

### 1. Execute to completion

- Do not stop because of context pressure, a failed first approach, or one blocked subtask. Use Pi's native compaction; checkpoint before compaction and resume from the exact next unfinished step.
- Do not wait for routine user approval. If one path is blocked, investigate alternatives and complete independent work first.
- **Blocked work must not stop execution.** Record the blocker, its evidence, attempted alternatives, and the smallest external decision needed; then continue every independent task.
- Separate implementation from verification. A code change is not complete because it looks correct or because a plan says it is done.
- Do not substitute analysis, a progress report, or the easiest subset of the task for implementation.

### 2. Define and track acceptance criteria

Keep execution proportional to task size.

- For a routine task that can be completed in one focused implementation pass, do not create or update `PLAN.md`, `PROGRESS.md`, `DECISIONS.md`, or `BLOCKERS.md`. Track the acceptance criteria in the task itself, implement, verify, review, and finish.
- Use task-specific `PLAN.md`, `PROGRESS.md`, `DECISIONS.md`, and `BLOCKERS.md` only for genuinely multi-stage work: broad integrations, cross-cutting refactors, long-running investigations, or work with multiple independent deliverables/blockers.
- For substantial work, record the target branch, base commit SHA, scope, and acceptance criteria in `PLAN.md`; update `PROGRESS.md` at meaningful milestones; record consequential trade-offs in `DECISIONS.md`; keep `BLOCKERS.md` limited to real unresolved blockers.
- Do not create documentation merely to report that a small task has started or finished. Do not copy unrelated plans or stale progress from another branch. Preserve historical notes, but label inherited or superseded tasks clearly.
- Track each acceptance criterion as not started, in progress, implemented, or verified when a task has enough complexity to benefit from a written tracker. Only verified criteria count as complete.

### 3. Never run the full test suite — focused tests only

- **Never run the full test suite, in any situation, for any task, at any risk level.** That covers `npm test`, `npm run test:release-tools`, any `--test` invocation over every `app/`, `lib/`, `runtime/`, `scripts/`, `components/`, `hooks/`, `relay/`, `relay-shell/` or `public/` test file, and any full target-baseline or full merged-tree suite. This project does not need one from an agent: CI is the whole-tree gate and runs the full suite on every push and pull request. A user may run it by hand; an agent never does. Pinned by `scripts/agent-test-policy.test.mjs`, which fails on the permissive wording ("not automatic", "at most once by default", "only when the level requires it").
- Classify the change using [Merge Verification](docs/merge-verification.md) before choosing checks. Select the lowest level that adequately covers the actual regression risk; repository size, number of commits, or a multi-file diff alone does not make a task high risk — and no level ever asks for a full suite.
- Start with the narrowest meaningful tests for the changed behavior and directly affected callers. Inspect nearby tests and call sites; do not run unrelated test files merely because they are easy to invoke.
- A higher level means broader *focused* coverage — a focused file per affected area, the relevant static, integration, E2E and build checks — never a bigger test run. `node --experimental-strip-types --test <the files you need>` is the command; the level changes how many files you name, not the scope you sweep.
- Run typecheck and lint only when relevant to the changed files, affected types, or explicit project/CI requirements. A CSS-only, text-only, or other non-code change does not automatically require repository-wide typecheck and lint.
- Never run a full target-baseline suite. Baseline evidence is CI's result for the exact target commit, or a recorded report. A baseline is reusable only when its target SHA, Node version, dependency-lockfile hash, test command, and relevant environment match. When no trustworthy matching result exists, say so and record the comparison as unverified; do not generate the baseline locally.
- A merge is verified the same way: focused tests for the merged surface and the relevant integration checks, with CI's run as the whole-tree gate. Never a local full-suite run at L1, L2, or L3.
- Never skip relevant tests solely to make verification faster.
- Never automatically rerun a timed-out or failed test command with a longer timeout. First inspect the actual process exit status, captured output, last completed test, reporter behavior, and resource usage. Then decide whether a focused retry, a corrected invocation, or CI is the appropriate next step. A retry requires a specific diagnosis and documented reason.
- Preserve test output in a file when useful, but do not pipe a live test process through a command that can obscure its exit status or output. Use a reporter that emits incremental results; inspect the log while the process is running.
- Compare results with a matching recorded baseline when one exists. Classify failures as pre-existing, newly introduced, fixed, flaky/environment-dependent, or infrastructure failures. A matching test name alone does not prove a failure is pre-existing; compare the assertion/error and execution context.
- **Pre-existing failures are in scope: fix them all.** A baseline classification explains why a failure is not a regression; it never licenses leaving one standing. When focused tests, lint, typecheck, a static repository rule, or a relevant E2E run surfaces a failure, verify it reproduces on the base state (stash the task diff, or run the check at the base commit), then fix every one of them: on the task surface, in the task commit; off it, in a dedicated commit of its own. Name each fixed failure and its check in the final report. A task is not complete while a reproducible failure stands. The only outs: a check that cannot run at all in this environment (record the exact command, the exit evidence, and the unverified scope), and a failure the user has explicitly scoped out.
- Run independent checks concurrently only when resource use permits; avoid launching duplicate test runs that contend for CPU, memory, or disk.
- If a test cannot run because of an external dependency or environment limitation, try a meaningful alternative and state exactly what remains unverified. Do not weaken or delete tests to make a report green.
- Never claim a build, test, lint, typecheck, browser check, or benchmark passed unless it actually ran and passed.

### 4. Verify the result, not just the patch

- Review the complete diff and inspect the affected behavior and edge cases.
- Run the checks selected for the task's verification level; do not interpret this general instruction as requiring every check for every change.
- Check for regressions, security issues, stale state, races, unbounded caches, unnecessary work, and compatibility problems when relevant to the changed surface.
- Re-run only the relevant verification after fixes. Do not rerun unrelated suites.
- The task is complete only when its acceptance criteria are satisfied and the evidence is recorded at a level proportionate to the task.

### 5. Work safely across branches and worktrees

- Create the requested branch from the exact requested base ref; record and verify the starting SHA before editing.
- Never reset, clean, overwrite, or stage unrelated user changes. Stage only files this task changed; never use `git add -A` unless the entire working tree is known to be authored by this task.
- Treat each Git worktree as an independent checkout: it needs its own install (`npm run ci:safe`, which builds the new tree in a staging copy and lands it by renames and leaves its Pi SDK runtime running; plain `npm ci` does neither), and the launchers say so in one line when `node_modules` is missing (never a `Cannot find module` loader stack). Dev servers in every checkout try port 30141 first and walk up to the first free port; set `PI_WEB_PORT` or pass `-p` / `-port` / `--port` (with a space: npm swallows the glued `-p30141`) to request a specific port, which is then used as asked and fails loudly when occupied.
- Do not rebase or rewrite a shared branch. Never force-push a branch you did not create, and never push `main` / `master` directly.

### 6. Commit and push verified work

Once the relevant verification passes:
- Commit focused changes with a message describing the behavior and cause, using the repository's commit style.
- Push the requested branch with `git push -u origin <branch>`; never push directly to a protected/default branch.
- Verify the remote ref points to the expected commit and check `git status --short`.
- If a genuine blocker prevents a commit or push, finish all independent work and report the exact blocker. Never imply uncommitted work was pushed.

### 7. Leave no dev server, runtime, or background process behind

**A task that started a process is not finished until that process is stopped.** Every launcher
(`npm run dev`, `web`, `start`, `dev:lan`) starts a web process and makes sure a **separate** Pi SDK
runtime exists for the checkout, and the runtime is spawned `detached`: it is in no server's process
group, so Ctrl-C, a `next dev` exit, an HMR restart, a closed shell, and stopping the server's
background task all leave it running. The task ends with:

- Stop the server this task started (`bg_kill` for a `bg_run` task, SIGTERM for a shell it launched).
- Read the launcher's own line, because it says what the task owns: `Pi SDK runtime: started (pid …)`
  is this task's runtime; `Pi SDK runtime: adopted the runtime already running for this checkout
  (pid …)` is the user's daemon and is **not** the task's to stop.
- Stop the runtime this task started with `npm run runtime:stop`: it asks that checkout's runtime
  over its own socket, which flushes its sessions and stops its MCP children. `npm run dev:stop`
  (`node bin/runtime.mjs dev-stop`) does that too, and first stops the Next.js server this
  checkout's launcher started (via the dev-server record the launcher writes), so the port is
  freed as well.
- Never stop an adopted runtime, never `pkill`/`killall` a runtime, never delete an endpoint record
  or unlink a socket. Only the supervisor stops a runtime, only its own checkout's, over its own
  socket with its token; a removed address strands the clients of a live runtime, and an adopted
  runtime serves conversations the user has open. Leave it running and say so.
- Verify and report: `npm run runtime:status` prints `Pi SDK runtime: not running (…)` once this
  task's runtime is gone, `lsof -nP -iTCP:<port> -sTCP:LISTEN` prints nothing once the server is
  gone, and the final report names what was stopped and what was deliberately left running.

Teardown happens before the final report, and it happens for a blocked task too: a task that stopped
early and left a server, a runtime, or a `bg_run` process running has left the user a leak, not a
paused task. Pinned by `scripts/agent-runtime-hygiene.test.mjs`.

### 8. Report exact commit metadata

A task that modifies project files and creates commits MUST end with a **Git Commit Summary** section, one block per commit in chronological order, containing:
- The complete commit subject.
- The full commit hash.
- The commit timestamp, including timezone.
- Every file changed by that commit.

Read metadata from Git, never memory: `git log --format=fuller`, `git show --stat --format=%H`, and `git diff-tree --no-commit-id --name-only -r <hash>`. Never guess or reconstruct commit metadata. If no commit was created, say so explicitly; list uncommitted files separately.

## Quick Start

```bash
npm run dev   # first free port from 30141; -p / --port / PI_WEB_PORT override
```

Stop what you started (§7): the server process, then `npm run runtime:status` to see the runtime and
`npm run runtime:stop` for a runtime the launcher printed as `started`; one it printed as `adopted`
is the user's daemon and stays running.

Typecheck: `node_modules/.bin/tsc --noEmit` · Lint: `npm run lint`

**Never run `next build` during dev**: it pollutes `.next/` and breaks `npm run dev`.

---

## Local environment traps

- **Building (or starting a fresh `next dev`) from inside the Pi desktop app's shell
  fails.** The app exports `NODE_ENV=production`, `__NEXT_PRIVATE_ORIGIN` and
  `__NEXT_PRIVATE_STANDALONE_CONFIG` (its own serialized Next config, from which function
  values are gone). Next's CLI prefers that serialized config over `next.config.ts`, so
  `next build` dies with `TypeError: generate is not a function` and a fresh `next dev`
  with `Missing field turbopackMemoryEviction` — while a dev server that was already
  running keeps working, which makes it look like a repo bug. `scripts/prepare-desktop.mjs`
  deletes both `__NEXT_PRIVATE_*` vars for this exact reason; do the same (or run from a
  normal terminal) before any `next build` / `npm run test:e2e`.
- **A `next build` that runs while a `git merge`/`checkout` rewrites the working tree dies in
  webpack with `TypeError: Cannot read properties of undefined (reading 'length')` at
  `WasmHash._updateWithBuffer`.** Measured on `test-merge/test-merge-pi-desk-main`: the build died at 34s of
  "Creating an optimized production build" on a mid-merge branch (16 files unstaged, 93 staged; merge commit
  `552a616` landed right after). The stack is webpack's fs-snapshot aggregation (`FileSystemInfo`/ContextTsh
  `_resolveContextTsh` tail callback) feeding a fileinfo with `hash: undefined` into the wasm md4 hash, the
  upstream defect class of webpack #21636 / #17372, and it fires when a scanned file is replaced under the
  build. The merged tree is sound: `npm run build` passed cold (`.next/cache/webpack` created fresh), passed
  warm (cache rehydration) and passed in the isolated `.next-desktop` dir. Never chase a repo bug for this
  stack: finish the merge, delete `.next/cache/webpack` if the crash left a partial cache, re-run.
- **The Pi desktop app's shell exports the model provider's environment**
  (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`,
  `ANTHROPIC_DEFAULT_*_MODEL`, `PI_MODEL`, `PI_PROVIDER`, …). A test that assumes
  "no provider has credentials, so the session has no usable model" passes in CI
  and fails from this shell, because pi-web's runtime sees a working built-in
  model. Tests in that class clear the provider variables around their own body
  and restore them (`lib/rpc-manager-chat-only.integration.test.mjs` is the
  pattern); never "fix" such a failure by weakening the assertion.
- The `node` on `PATH` may not be the one the project runs on: the Pi app bundles its own
  runtime, while a dev server started from a terminal uses another install. Use the port
  printed by `npm run dev` / `npm run web` (concurrent checkouts automatically move to the next free port), then check
  with `ps -o command= -p $(lsof -nP -iTCP:<port> -sTCP:LISTEN -t)`.
- **The Pi desktop app's shell exports the runtime's coordinates for the checkout it launched from**
  (`PI_RUNTIME_CWD`, `PI_RUNTIME_PROJECT_ROOT`, `PI_RUNTIME_LOG`, `PI_RUNTIME_ENDPOINT_FILE`), and
  `scripts/dev-server.mjs` honours them (`const cwd = process.env.PI_RUNTIME_CWD ?? pkgDir`). So
  `npm run dev` from this shell in a **worktree** starts Next in the worktree and hands the app the
  **main checkout's** runtime. Measured: a worktree dev server printed `Pi SDK runtime: adopted the runtime
  already running for this checkout (pid 46736, unix) · log …/runtime-502048e39f862bd0.log` — the main
  checkout's record — and its routes answered that checkout's state. This is a documented override working,
  not a keying bug: unset those four variables (or use a normal terminal) before measuring a checkout's own
  runtime, and read the adopted pid and the log path the launcher prints — they name the runtime the app is
  actually talking to.
- `npm run test:e2e` refuses to start while a dev server holds `.next/dev/lock`, and
  `E2E_SERVER_MODE=start` (the mode CI uses) needs a production build. Both can be
  satisfied without touching the dev state by building into the isolated desktop dir and
  pointing the harness at it:
  `PI_WEB_DESKTOP_BUILD=1 node_modules/next/dist/bin/next build --webpack` then
  `E2E_SERVER_MODE=start PI_WEB_DESKTOP_BUILD=1 node e2e/run.mjs` (`next.config.ts` swaps
  `distDir` to `.next-desktop`, which is gitignored).
- **npm 11 blocks dependency install scripts by default.** `npm ci` then prints
  "N packages have install scripts not yet covered by allowScripts" and silently skips
  them, so a fresh install leaves `node-pty` (the desktop terminals), `esbuild`,
  `unrs-resolver` and `protobufjs` unstaged and the app fails in ways that look like repo
  bugs. The approvals are pinned per version in `package.json`'s `allowScripts`
  (`npm install-scripts approve <pkg>` writes them; `npm install-scripts ls` lists the
  gaps). Keep that field in the tree, review it when dependencies move, and never blanket
  `approve --all`. **Reinstall with `npm run ci:safe`, not plain `npm ci`**: it takes a per-checkout
  install lock, **leaves this checkout's Pi SDK runtime running** (it is the user's daemon; `--stop-runtime`
  is the opt-in, and `--keep-runtime` is an accepted no-op), refuses to install under a dev server serving
  this checkout (or stops it with `--stop-server`), and builds the new tree in a staging copy
  (`node_modules.staging-*`) and lands it with two renames, so the path a live process resolves lazy
  `import()`s through is never empty; `--in-place` runs the old park-then-install shape. **Flags go after `--`** (`npm run ci:safe -- --stop-runtime`): npm 11
  parses a bare `--flag` as its own config — the user's transcript shows `npm warn Unknown cli config
  "--keep-runtime"` above a banner with no arguments — so the flag silently vanished and produced the
  opposite action. The script also reads npm's record of a swallowed flag (`npm_config_*`) and prints the
  resolved options first. Plain `npm ci` does none of that. Two measured failures are the reason: it fails
  with `ENOTEMPTY: directory not empty, rmdir node_modules/<pkg>` when anything re-creates an entry in a
  directory its parallel teardown just emptied (a live server, a second npm, an MCP `npm exec` — which is
  why repeating it seconds later succeeds), and it deletes the dependencies under a live runtime, which
  then keeps answering `/health` from memory while every lazy `import()` fails — measured with the real
  thing: `npm run dev`, one prompt, five subagents, `npm run ci:safe` twice, and four subagent runs died on
  `Cannot find module …/pi-ai/dist/api/openai-completions.js`. Parking the old tree first did **not** fix
  that: a live Node process holds no fd on a module it has already compiled and resolves its next
  `import()` against `node_modules/<pkg>` by path, and the park removes that path for the length of the
  install. The staged install plus the install fingerprint is the answer: the runtime keeps running on the
  tree it booted from, keeps resolving it, and reports that the tree moved. **The staging copy is a full copy
  of the checkout (5.3 GB measured) and it is not inert.** `tsconfig.json` includes `**/*.ts`, the copy carries
  `demo/types/pi-sdk-stubs.d.ts`, and an ambient `declare module "@earendil-works/pi-*"` is program-global, so
  one left behind by an interrupted run makes `npm run build` type check every real `app/` and `lib/` file
  against the demo's pi stubs: measured 123 "has no exported member 'ModelRuntime'"-style errors plus 141
  implicit-`any` parameters, in a tree that type checks clean with the copy excluded. `exclude:
  ["node_modules"]` does not cover it, because that entry names that directory, not a sibling of it. So
  tsconfig excludes `node_modules.staging-*`/`node_modules.trash-*`, `.gitignore` ignores both, the standalone
  trace excludes both, and `ci:safe` sweeps a stale copy at the start of the next run (`listStagingTrees`,
  `sweepStagingTrees`, pinned by `scripts/next-build-config.test.mjs` and `scripts/reinstall-deps.test.mjs`). A first `npm run dev` from this shell also hits the `__NEXT_PRIVATE_*` trap above.
- A worktree's `node_modules` can lag the lockfile (created before an SDK bump), which
  fails tests that pin newer SDK behaviour. `npm run check:deps` (the `pretest` step)
  names the mismatched packages; `npm ci` fixes it.
- Windows test fixtures use `scripts/test-platform.mjs`: directory links are junctions,
  unavailable file links skip only their own subtests, and POSIX mode checks remain
  active on POSIX hosts. Shell-command fixtures select native Git Bash inside the
  test process; trust fixtures must not inherit the user's ancestor skills. Await
  session shutdown before deleting MCP working directories. Real PTY integration
  runs in a child process; fake-clock tests use a controlled PTY.
- **`next dev` rewrites `AGENTS.md`**: it appends a "This is NOT the Next.js you know" block
  to this file on every start. Preserve the project and user instructions here; review generated
  additions separately and never reset the entire file to discard development output.

### Upgrading pi

pi's packages up to 1.2.0 depend on each other with `^` ranges (1.3.0 pins them exactly), and the published pi-web's dependencies resolve afresh on install (no lockfile ships). Install every `@earendil-works/*` package the tree holds, the SDK's own dependencies included (`pi-codemode`, `pi-mcp`, `pi-telemetry`, …), with `npm install --save-exact`, so npm reuses those exact versions for the SDK's ranges. `lib/pi-packages.test.mjs` fails on any pi package that is not pinned that way; pi-web 0.12.0 pinned four, and installs after pi 1.2.0 paired pi-coding-agent 1.1.0 with pi-codemode 1.2.0.
`package.json`'s `overrides` rebind `pi-background-tasks`' published peer range
(pi `^0.81 … ^0.84`) to this app's own pi packages with `"$@earendil-works/pi-*"` references, so a
bump needs nothing there and a plain `npm ci` (every workflow uses it) keeps resolving; the seam is
pinned by `lib/background-tasks/integration.test.mjs`.

---

## Architecture

- **Browsing** (read-only, no AgentSession): `GET /api/sessions` lists `~/.pi/agent/sessions/`; `GET /api/sessions/[id]` reads the `.jsonl` through SDK `SessionManager` helpers and `lib/session-reader.ts`, or an open wrapper's in-memory `SessionManager`. `GET /api/agent/running` snapshots the running ids.
- **Sending**: `POST /api/agent/[id]` → `startRpcSession()` (`lib/rpc-manager.ts`) creates the AgentSession in-process (`createAgentSessionFromServices()`); `session.send(cmd)` → `session.prompt()`.
- **Events**: `GET /api/agent/[id]/events` streams SSE `data: {...}` from `session.onEvent()`, fed by `session.subscribe()`.
- **Product scope**: a light web wrapper around pi, not an IDE or a platform of its own. Before adding a feature, check the out-of-scope list in [CONTRIBUTING.md](CONTRIBUTING.md).
- **Extension compatibility (principle)**: extensions written for the pi CLI must behave the same here. Fix display problems in the web client; never add pi-web-only options or fields to the extension API (`ctx.ui.*` options, `extension_ui_request`). pi's TUI (`node_modules/@earendil-works/pi-tui`) is the reference for what an extension asking for something means.

---

## Code navigation: build the CodeGraph index, then search through it

Before the first code search in a checkout, `codegraph status`; with no `.codegraph/` directory run `codegraph init` there (gitignored, never committed; `codegraph sync` refreshes after a branch switch, merge, or bulk edits). Then answer architecture, call flow, where-is-symbol, and impact questions through the index with the `codegraph_*` tools (the `@vndv/pi-codegraph` plugin) **before** grep/read: `codegraph_explore` for broad "how does this area work", `codegraph_search` for a symbol name, `codegraph_node` for one symbol with its callers/callees trail, `codegraph_callers` / `codegraph_callees` for call flow, `codegraph_impact` for the radius a change reaches, `codegraph_files` for layout, `codegraph_status` for index health. Keep `grep`/`read` for literal text and non-code files only. CodeGraph describes the code, not its behavior — reading the source it names, then tests, stays the verification. Full rules: [workflow.md](docs/agents/workflow.md) (Code navigation with CodeGraph).

---

## File Map

```
app/api/
  sessions/route.ts               GET  list all sessions
  sessions/[id]/route.ts          GET/PATCH/DELETE session
  sessions/[id]/context/route.ts  GET ?leafId= — context for a specific leaf
  sessions/[id]/file-diff/route.ts GET ?path= — the diff one session's write/edit/apply_patch calls made to a file
  sessions/[id]/last-run/route.ts GET — the last run's start and end, for the completion notice's sentence
  sessions/[id]/export/route.ts   GET exported HTML for a session
  agent/new/route.ts              POST { cwd, message, toolNames?, provider?, modelId? }
  agent/[id]/route.ts             GET state | POST any command
  agent/[id]/events/route.ts      GET SSE stream
  agent/running/route.ts          GET currently-running session ids
  agent/running/events/route.ts   GET SSE stream of currently-running session ids
  agent/tasks/route.ts            GET live task snapshots (running step, waiting dialogs, last outcome) for the Tasks page
  app-events/route.ts             GET one SSE for the app-wide news (?topics=backgroundTasks,scheduled,running) — the browser's single stream for all three
  calendar/route.ts               GET ?from=&to= (ms) prompts per session, scheduled runs and planned slots for the Tasks calendar
  remote-access/route.ts          GET/PUT Tailscale remote-access setting (PUT only from loopback)
  network-proxy/route.ts          GET/PUT the app's HTTP proxy setting (PUT only from this computer); test/route.ts POST a connection test
  push/{config,subscribe,unsubscribe,test}/route.ts  Web Push key, device subscriptions, test send
  relay/route.ts                  GET/PUT encrypted relay status and config (PUT local-only)
  relay/pairing/**                POST pairing QR ticket, POST [id] approve/deny (local-only)
  relay/devices/[id]/route.ts     DELETE revoke a paired phone (local-only)
  background-tasks/route.ts           GET this conversation's task snapshot | POST stop | stop-all (ids, or allRunning) | rerun | mark-seen
  background-tasks/task/route.ts      GET ?type=detail|logs — one task, a bounded log window
  background-tasks/events/route.ts    GET SSE — the extension's change frames and bridge changes
  background-tasks/running/route.ts   GET which conversations have tasks running (the extension's counts)
  background-tasks/running/events/route.ts GET SSE of that map — the composer's disc, the sidebar's mark
  auth/all-providers/route.ts     GET API-key provider list
  auth/api-key/[provider]/route.ts GET/POST/DELETE provider API key status/storage
  auth/login/[provider]/route.ts  GET OAuth/device-code SSE | POST manual code
  auth/logout/[provider]/route.ts POST OAuth logout
  auth/providers/route.ts         GET OAuth provider list
  cwd/validate/route.ts           POST validate/select a cwd
  default-cwd/route.ts            POST create ~/pi-cwd-YYYYMMDD
  files/[...path]/route.ts        GET file contents for viewer
  home/route.ts                   GET user home directory
  models/route.ts                 GET { models, modelList, defaultModel }
  models/enabled/route.ts         GET/PUT enabledModels switches for the Models panel
  models/refresh/route.ts         POST fetch provider catalogs from pi.dev on demand
  models/nonchat/route.ts         GET classifier + image models (with sign-in state) and the global Code mode choice
  models-config/route.ts          GET/PUT — read/write ~/.pi/agent/models.json
  models-config/catalog/route.ts  GET models.dev pricing presets
  models-config/discover/route.ts POST fetch a configured provider's upstream model list
  models-config/builtin-match/route.ts GET ?baseUrl=&modelId= built-in providers at that endpoint + pi's settings for the model
  models-config/test/route.ts     POST test a configured model/provider
  plugins/route.ts                GET/POST package plugin management
  skills/route.ts                 GET/PATCH loaded skills and disable-model-invocation
  skills/install/route.ts         POST install skills through npx skills add
  skills/project/route.ts         POST turn a skill on, off, or remove it in one project
  skills/search/route.ts          GET/POST skills.sh search
  scheduled-tasks/**              GET/POST tasks, PATCH/DELETE [id], POST [id]/run, GET [id]/runs, POST run seen, POST preview, GET events (SSE)
  worktrees/route.ts              GET list / POST create / PUT switch branch / DELETE git worktrees
  worktrees/fetch/route.ts        POST git fetch --prune + fresh branch lists
  desktop/read-images/route.ts    POST read natively-picked images into attachment payloads
  desktop/save/route.ts           POST copy a file to, or write bytes at, a natively-picked path
  artifacts/settings/route.ts     GET/PUT the "artifacts in the side panel" prompt switch
  session-title/settings/route.ts GET/PUT the "name sessions automatically" switch
  artifacts/route.ts              GET ?q= artifacts across all sessions (Artifacts page)
  artifacts/item/route.ts         GET ?session=&identifier= one artifact with every version
  artifacts/file/route.ts         GET ?path= one written/edited file's calls | ?session=&toolCallId= a write's content

lib/
  agent-client.ts      typed fetch helper for /api/agent commands
  artifacts.ts         `:::artifact` scanner, markdown encoding, version collection
  artifact-store.ts    client store shared by ChatWindow, message cards and the artifact panel
  artifact-index.ts    server index of artifacts in every session file (Artifacts page)
  artifact-settings.ts / artifact-guide-extension.ts  prompt switch file + `<artifacts>` prompt section
  html-preview.ts      inline HTML/SVG/React preview detection, sandbox, srcdoc bootstrap, React document
  preview-runtime.ts   loads public/preview-runtime/ (bundled React, Sucrase, Tailwind) for React previews
  app-prefs.ts         APP_PREF_KEYS + typed localStorage accessors (SSR/private-mode safe)
  pi-desk-config/store.ts  the canonical pi-desk-conf.json (user-adjustable preferences): repo-root tracked config on purpose (local-model preferences, no secrets), cross-process lock, startup-only import of the brief agentDir copy back (see settings-ui.md)
  desktop-connection.ts useDesktopConnection() — local server health probe for the reconnect banner
  desktop-native.ts    native dialogs, open/reveal path, external links, save/import, window lifecycle
  desktop-notify.ts    native completion notifications (skipped while the window is focused)
  draft-store.ts       local draft persistence helpers
  draft-attachment-store.ts  a draft's screenshots and text files, in IndexedDB, across a reload
  composer-copy-store.ts  one composer copy per device: shared composer key, per-device record, write token, size caps
  send-later.ts        Send Later's own half: the moment presets, the pill's label, the `Once` task input that targets this conversation
  sidebar-send-later.ts  the sidebar's half: the synthetic row for a scheduled prompt whose conversation has no file, and the mark a listed conversation's row wears
  image-compress.ts    the canvas compression an oversized picture goes through before it becomes an attachment
  composer-copies.ts   the client's push (debounced) and poll (visible tab) for its own copy and the other devices' list
  composer-panel-placement.ts  a composer menu's width and the box it opens in (never under the sidebar)
  device-identity.ts   this browser's device id, its slug (`mac`/`iphone`/`ipad`) and its copy tokens
  file-access.ts       allowed file roots for /api/files and worktrees
  file-watch-stream.ts  one SSE for a page's file watchers (`?type=watch-all`); the per-file `?type=watch` stays
  file-watch-channel.ts  the client's leader-elected file-watch stream, per-file dispatch (the browser's six connections per host)
  app-events/topics.ts  each app-wide topic's publisher, snapshot and frame, and the frame's `topic` stamp
  app-events/bus.ts     the browser's one shared app-events stream (`pi-web:app-events`) and its subscribers
  fetch-timeout.ts      fetchWithDeadline / PANEL_READ_TIMEOUT_MS: a read that drives a loading state answers in its deadline or reports itself with the caller's words
  file-paths.ts        client/server path encoding helpers
  background-tasks/protocol.ts  the host contract: channels, schemas, frames, parsers, error codes
  background-tasks/host-client.ts  the session's host client: lease, sequence, retry, de-duped changes
  background-tasks/extension.ts  the installed entrypoint, the dev switches, the one-activation dedupe
  background-tasks/bridges.ts  one host client per live conversation, keyed by session, grouped by cwd
  background-tasks/service.ts  the conversation's snapshot, the frozen stop_all, the log window
  background-tasks/running-index.ts  the extension's running counts per conversation, for the controls that are not the card
  background-tasks/notification.ts  the extension's completion notice, named so the chat leaves it out
  background-tasks/completion-gate.ts  the run a finished task woke, and whether this conversation has background work at all
  background-tasks/session-view.ts  filters, counts, badges, durations, the follow rule, the detail rows
  enabled-models.ts    pure minimal-edit engine for the `enabledModels` pattern list
  enabled-models-runtime.ts  SDK adapter: per-pattern resolution, provider kinds, settings IO
  markdown.ts          shared markdown helpers
  npx.ts               npx runner used by skill install
  pi-types.ts          local structural types for pi SDK objects
  network-proxy.ts    Settings › General › Network proxy: process.env + dispatcher rebuild; network-proxy-test.ts the connection test
  rpc-manager.ts      AgentSessionWrapper + registry + startRpcSession
  scheduled-tasks/    scheduler, runner, cron, store, run index for scheduled tasks (see docs/agents/scheduled-tasks.md)
  session-reader.ts   SessionManager wrappers + path cache + buildSessionContext adapter
  session-file-diff.ts  a file's diff rebuilt from one session's write/edit/apply_patch records
  session-last-run.ts   a session file's last run: its start, end, and how long (the notification's numbers)
  task-completion-server.ts  the one announcer of a finished run: push + ntfy + macOS notification, once per run
  notification-tags.ts  the notification tag and the windows every channel shares (public/sw.js mirrors it)
  local-notification.ts  the macOS notification the server raises, and the installation's switch
  ntfy-publish.ts  publish one ntfy message (the route's Test notice and the announcer)
  project-skills.ts   a project's own `.pi/skills` folder: copy a skill in, flip it, take it out
  panel-workspace.ts  the right panel's own record (`pi-web:panel-workspace-v1`): open, expanded, `panelCwd` (the file list's folder), `gitCwd` (the Git view's own repository), the file tabs with their mode/wrap/scroll, the shells, the file list, the Git view, the columns and the tab order — the panel belongs to no conversation
  skill-roots.ts      the skill folders of a project and of the user, read by listing and writer
  skill-shadowing.ts  the twin file pi's one-name loader hides, back on the Skills list
  session-prompts.ts  every user prompt with its time and reply, read on demand for the Tasks calendar (fingerprint cache)
  tool-presets.ts     PRESET_NONE/DEFAULT/FULL + getPresetFromTools()
  terminal-focus.ts   the terminals' input fields and a phone's keyboard rules: the focus must *move*, one gesture cannot blur-then-focus, a read-only field opens nothing (the always-editable way in is `components/TerminalComposer.tsx`)
  types.ts            shared TypeScript types
  normalize.ts        normalizeToolCalls() — field name mismatch between file format and our types
  unparsed-tool-call.ts   the tool call a model printed as text, and the note that names it
  unparsed-tool-call-extension.ts  pi's settle boundary: one more request when a turn ends on that call
  workspace-state.ts  persisted session/cwd/file-tab restore for desktop cold starts
  worktree.ts         project/worktree resolution and git worktree operations

components/
  AppShell.tsx        layout + URL state + tab management
  SessionSidebar.tsx  session tree + FileExplorer
  ChatWindow.tsx      chat composition + completion sound wrapper; the two composer cards (the dock's, and the one a prompt's row opens with "Edit from here") built from one `composerProps` object
  TopbarBackgroundTasksButton.tsx  the title-row task chip: the row's pill, the running count, the unread-failure mark
  BackgroundTasksIcon.tsx  the task glyph the chip, the card's head and a sidebar row share
  BackgroundTasksRunningContext.tsx  the running counts, handed to the sidebar's rows (a row asks for its own)
  SendLaterWaitingContext.tsx  the Send Later prompts conversations are holding, handed to the same rows (the Scheduled clock in front of a title)
  TopbarBackgroundTasksButton.tsx  the button's badge data (the merged counts of the project's live conversations)
  BackgroundTasksPanel.tsx  the header's card: filters, rows, details, the log tail, stop-all, the unavailable states
  TopbarElapsed.tsx   the header's live clock since the last prompt; its own component so a 1s tick re-renders the chip, not the shell
  ClockIcon.tsx       the clock glyph every duration label shares
  ChatInput.tsx       the composer card: the `+`, the prompt, Send (every control lives in the `+`'s menu); the compact quote box
  ComposerPlusMenu.tsx  the composer's `+` hub: Compacting (stop), Add files, Side chat, Send Later, Model, Reasoning, Tools, Session automation
  ComposerAttachments.tsx  the attachment pair every prompt box shares: the image strip, the file chips, the hidden picker, the two hooks
  ComposerSendLater.tsx  Send Later's rows in the `+`'s page and the time pill above the composer card
  ComposerDeviceCopies.tsx  one read-only row per other device's composer copy, docked above the composer
  SideChatIcon.tsx    the side-chat bubble every place that marks one draws (composer, sidebar, header, panel, tab, quote bar)
  MessageView.tsx     renders one message (user/assistant/toolCall/toolResult)
  BranchNavigator.tsx in-session branch switcher
  MarkdownBody.tsx    markdown renderer
  CodeBlockIcons.tsx  the fenced block's header glyphs: wrap, the copy, the copy's one-second check
  HtmlPreviewBlock.tsx / HtmlPreviewErrorBar.tsx  inline previews and their error strip
  ArtifactCard.tsx / ArtifactPanel.tsx / ArtifactView.tsx / artifact-tabs.ts  artifact card in messages, right-panel tab, shared viewer
  artifacts/          Artifacts page (cross-session list, search, preview) and its sidebar row
  ModelsConfig.tsx    modal for editing models.json (opened from sidebar bottom)
  EnabledModelsSection.tsx  model switches inside ModelsConfig, backed by enabledModels
  AgentsConfig.tsx    built-in subagent toggle + agent profile editor
  PluginsConfig.tsx   modal for installed package plugins
  SkillsConfig.tsx    modal for loaded/search/installable skills
  scheduled/          Scheduled page (list, detail, editor, run history) and its sidebar row
  tasks/              Tasks page (waiting / running / recent across projects), its Calendar mode (TaskCalendar, calendar-helpers) and its sidebar row
  RemoteAccessSection.tsx  Settings › General › Remote access (Tailscale) and "Notify this device"
  RelaySection.tsx    Settings › General › Remote relay: relay config, pairing QR, approvals, paired phones
  SettingsPanel.tsx   settings dialog; its General tab hosts the app intro, Version & Updates and the desktop-only switches
  AppUpdatesSection.tsx  Version & Updates block at the top of General
  desktop/DesktopAppSection.tsx  window/tray prefs; renders nothing outside Tauri
  FileExplorer.tsx    file tree inside sidebar
  FileIcons.tsx       file icon helpers
  FileViewer.tsx      file content in a tab
  FileViewModeMenu.tsx  a file header's one view button: the current view's glyph and a caret (no word painted), the file's views in a menu
  TabBar.tsx          tab bar (Chat + open file tabs)

hooks/
  useAgentSession.ts       messages, streaming, SSE, fork/navigate, reconciliation; built-in slash commands (/session, bare /mcp)
  useBackgroundTasks.ts    the task card's client: lease, snapshot, change stream, the log tick, dropped late replies
  useBackgroundTasksRunning.ts  the app-wide running counts (one shared stream) for the composer's disc and the sidebar's marks
  useAudio.ts              completion sound + AudioContext unlock
  useDragDrop.ts           shared drag/drop state
  useIsMobile.ts           responsive breakpoint
  useScheduledTasks.ts     shared store + SSE for scheduled tasks
  useKeyboardShortcuts.ts  Esc stops the running agent unless a field or nearer handler took it; Ctrl+Alt+N
  useResizablePanel.ts     drag/keyboard panel size kept per key; persistClamp: false never saves a short window's clamp
  useTheme.ts              theme state
  useBackgroundTasks.ts    the card's state: snapshot, change stream, actions, detail/logs, stale-reply guards
  useElapsedSince.ts       milliseconds since a timestamp, re-read every second; null on the first render so hydration matches
  usePanelWorkspace.ts     the panel's record: read once at mount (a layout effect, before the first paint), written on change (debounced, with a max wait, a `pagehide` flush and an unmount write)
```

---

## Topic Notes

Read the doc for the area you touch before changing it. Upstream docs (no prefix) come from pi-web; `fork-*` docs hold this fork's notes and win where the two disagree. For task execution, verification, subagents, and upstream intake, also follow [workflow.md](docs/agents/workflow.md).

- [sessions.md](docs/agents/sessions.md): AgentSession lifecycle and shutdown, fork vs in-session branching, the sidebar's on-disk Fork, session file rewrites, toolCall normalization, a run's message keys across the file read, SSE reconnect and tool events, a tool card's flat arguments as rows, transcript system / usage / context-edit entries, running-state polling, custom-message collapsing, streamed chunks re-rendering only the reply, streaming markdown block by block, hand-written anchors in rendered Markdown landing after the sanitizer's id prefix, Windows drive-letter Markdown links becoming `file:///` before sanitizing, user messages' raw HTML shown as text, ```svg fences previewed only as an `<img>`, display math's Copy button, long thinking rendered in pieces, a finished turn's duration, history caches (tool-result images, subagent runs, session views) and deferred code highlighting with Prism languages loaded on demand, a patch shown in one column or two, the session sidebar (toolbar row and its brand, project groups, their order and display names, pins, archive, new-session project adoption, the files below the sessions or in a tab), the project/worktree bar above a fresh composer (the header: brand, then the bar) and what it carries across the remount, exported HTML, the extension status bar and its `command:` buttons, extension UI colors (pi's palette theme, the page's light/dark ANSI palette), cache and cost notices (pi's `notices.*` settings), the read-only Debug panel (connections, server state, sessions the server holds). Files: `lib/rpc-manager.ts`, `lib/session-reader.ts`, `lib/session-fork*.ts`, `lib/session-delete.ts`, `lib/normalize.ts`, `lib/message-keys.ts`, `lib/session-tree.ts`, `lib/session-ui-state*.ts`, `lib/sidebar-prefs.ts`, `lib/sidebar-actions.ts`, `lib/session-links.ts`, `lib/favicon-badge.ts`, `lib/new-session-context.ts`, `hooks/useAgentSession.ts`, `hooks/useSessionUiState.ts`, `hooks/useSidebarMotion.ts`, `hooks/useGroupDrag.ts`, `hooks/useFilesPlacement.ts`, `hooks/useStableList.ts`, `hooks/useResizablePanel.ts`, `app/api/agent/**`, `app/api/sessions/**`, `components/SessionSidebar.tsx`, `components/PiWebTitle.tsx`, `components/SessionTree.tsx`, `components/SidebarMenu.tsx`, `components/SidebarToast.tsx`, `components/SidebarIcons.tsx`, `components/ProjectWorktreePicker.tsx`, `components/NewSessionContextBar.tsx`, `components/WorktreeCreateForm.tsx`, `handleNewSession`, `handleSelectSession` and the bar's handlers in `components/AppShell.tsx`, `components/BranchNavigator.tsx`, `components/MessageView.tsx`, `lib/message-display.ts`, `lib/patch.ts`, `components/FileViewer.tsx`, `components/MarkdownBody.tsx`, `lib/markdown.ts`, `lib/markdown-blocks.ts`, `lib/streaming-message.ts`, `hooks/useStreamingSelector.ts`, `lib/turn-duration.ts`, `components/MermaidBlock.tsx`, `components/SvgBlock.tsx`, `lib/highlight-queue.ts`, `lib/prism-languages.ts`, `hooks/usePrismLanguages.ts`, `lib/session-view-cache.ts`, `components/CodemodeToolView.tsx`, `components/ExtensionStatusBar.tsx`, `components/ExtensionWidgets.tsx`, `lib/extension-ui-theme.ts`, `components/AnsiText.tsx`, `lib/transcript-notices*.ts`, `components/TranscriptNotices.tsx`, `app/api/notices/**`, `lib/tool-fields.ts`, `lib/tool-execution-progress.ts`, `lib/ansi.ts`, `lib/debug-*.ts`, `lib/stream-client.ts`, `lib/page-stream-registry.ts`, `lib/page-debug.ts`, `lib/file-watch-registry.ts`, `components/DebugPanel.tsx`, `components/debug-panel-state.ts`.
- [tools.md](docs/agents/tools.md): tool presets and Chat only, exact system prompts, tool exposure, the codemode / tool-search / mcp built-ins, the read-only MCP policy, the Code mode and PowerShell `defaultTools` switches. Files: `lib/tool-presets.ts`, `lib/tool-preset-preference.ts`, `lib/chat-only.ts`, `lib/exact-system-prompt.ts`, `lib/builtin-extensions.ts`, `lib/mcp-read-only-policy.ts`, `lib/codemode-settings.ts`, `lib/powershell-settings.ts`, `lib/global-settings-file.ts`, `app/api/agent/new/route.ts`, `app/api/tools/settings/route.ts`, tool selection in `lib/rpc-manager.ts`.
- [mcp-runtime.md](docs/agents/mcp-runtime.md): the per-session MCP host (when servers register and connect, reported states, trust read on every sync, idle release); `/mcp` in the composer. Files: `lib/mcp-host.ts`, `lib/mcp-transport.ts`, `lib/mcp-status.ts`, `lib/mcp-command.ts`, `lib/mcp-config-key.ts`, MCP wiring in `lib/rpc-manager.ts` and `lib/builtin-extensions.ts`, `/mcp` handling in `hooks/useAgentSession.ts`.
- [mcp-settings.md](docs/agents/mcp-settings.md): Settings › MCP reads without running anything, masking, the trust dialog's server list, row states, notices, Code mode choice, trust from Settings, Escape stacking, every `mcp.json` write and undo. Files: `app/api/mcp/route.ts`, `app/api/project-trust/route.ts`, `lib/mcp-config-read.ts`, `lib/mcp-config-file.ts`, `lib/mcp-override.ts`, `lib/mcp-undo.ts`, `lib/mcp-secrets.ts`, `lib/mcp-server-display.ts`, `lib/mcp-json-error.ts`, `lib/project-trust.ts`, `lib/regular-file.ts`, `lib/stacked-dialog.ts`, `lib/settings-navigation.ts`, `components/McpConfig.tsx`, `components/mcp-config-helpers.ts`, `components/ProjectTrustDialog.tsx`, `components/SettingsPanel.tsx`.
- [mcp-test-sign-in.md](docs/agents/mcp-test-sign-in.md): Settings › MCP Test (route checks, bounded connection, `!command` queue, redaction, status store) and OAuth sign-in / sign-out. Files: `app/api/mcp/test/**`, `app/api/mcp/sign-in/**`, `lib/mcp-test.ts`, `lib/mcp-entry-request.ts`, `lib/mcp-status.ts`, `lib/mcp-sign-in.ts`, `lib/mcp-sign-out.ts`, `components/McpSignIn.tsx`, `components/mcp-sign-in-helpers.ts`, `components/OAuthPastePanel.tsx`.
- [mcp-add.md](docs/agents/mcp-add.md): Settings › MCP add (paste re-parsed on the server, host-variable confirmation, literal secrets kept global, fresh-folder trust, the add pane) and the paste importer's escaping and grammars. Files: `lib/mcp-add.ts`, `lib/mcp-import*.ts`, `lib/shell-words.ts`, fresh-folder trust in `lib/project-trust.ts`, `components/McpAddServer.tsx`, `components/mcp-add-helpers.ts`, the `add` action of `app/api/mcp/route.ts`.
- [models.md](docs/agents/models.md): default model and reasoning level, providers registered at session_start, mid-run reasoning changes, remote provider catalogs, `enabledModels` scoping and minimal edits, provider auth listing and credentials. Files: `app/api/models/**`, `app/api/models-config/**`, `app/api/auth/**`, `lib/default-preferences.ts`, `lib/model-scope.ts`, `lib/enabled-models*.ts`, `lib/model-catalog-refresh.ts`, `lib/deferred-provider-models.ts`, `lib/provider-listing*.ts`, `components/ModelsConfig.tsx`, `components/EnabledModelsSection.tsx`, `components/ModelSelector.tsx`, `components/SelectorRow.tsx`.
- [files-and-access.md](docs/agents/files-and-access.md): worktrees and project grouping, the file access allow-list (the `/api/files` security boundary), file tree visibility, the app's folder window (its places rail, filter, name/date order, hidden switch, keyboard), uploads and chat file drops, the right panel's kept-mounted file list and the request-only read rule, web password throttling. Files: `app/api/files/**`, `app/api/cwd/**`, `app/api/worktrees/**`, `app/api/file-index/**`, `app/api/web-auth/**`, `proxy.ts`, `lib/path-security.ts`, `lib/file-access.ts`, `lib/allowed-roots.ts`, `lib/linked-directory.ts`, `lib/session-file-references*.ts`, `lib/file-tree-visibility.ts`, `lib/file-upload-client.ts`, `lib/file-listing-cache.ts`, `lib/panel-read-rule.ts`, `lib/worktree.ts`, `lib/paths.ts`, `lib/directory-browser.ts`, `lib/directory-places.ts`, `lib/auth-throttle.ts`, `components/ProjectWorktreePicker.tsx`, `components/DirectoryPicker.tsx`, `components/NewSessionContextBar.tsx`, `components/FileExplorer.tsx`, `hooks/useDragDrop.ts`.
- [editors-and-search.md](docs/agents/editors-and-search.md): the one diff layout every diff reads (`Unified`/`Split`, app-wide), Select for Compare / Compare With (the shell owns the baseline), split editor groups (a split moves a tab, never copies it), the Diff pane's **right column is the file** and is typed in (one buffer with the `Edit` tab, auto save and `Cmd/S+S` write it; a commit tab, a comparison, a session's record and a truncated read stay read-only), and Find and Replace — the open file's Find and Replace is Monaco's own widget (`pi.editor.find` runs `actions.find`; the app draws no find row), the workspace panel on disk, with dirty files refused by name. One matcher (`lib/text-search.ts`), one diff renderer, one layout record. Files: `lib/diff-view-mode.ts`, `hooks/useDiffViewMode.ts`, `components/DiffView.tsx`, `lib/file-compare-ui.ts`, `lib/editor-groups.ts`, `lib/workspace-file-list.ts`, `lib/text-search.ts`, `lib/workspace-search.ts`, `app/api/files/search/route.ts`, `hooks/useWorkspaceSearch.ts`, `components/WorkspaceSearchPanel.tsx`, `components/file-tab-state.ts` (the reveal line and its token), `lib/image-src.ts` (a preview image with no target), `components/CodeEditor.tsx`, `components/FileExplorer.tsx`, `components/TabBar.tsx`, `hooks/useDesktopWorkspaceTabs.ts`, `lib/workspace-state.ts`, `lib/cancellation-gate.ts` (with `app/layout.tsx`'s head script), `e2e/editor-find.mjs`, `e2e/editor-view-state-cancel.mjs`, `components/FileViewer.diff-edit.test.mjs`, `components/MonacoDiffView.tsx`, `components/monaco-diff-models.ts` (the pair's addresses, release and line-read guard), `components/monaco-diff-models.test.mjs`, `e2e/file-diff-edit.mjs`, the panel strip, the tab menu and `renderPanelGroupBody` in `components/AppShell.tsx`.
- [settings-ui.md](docs/agents/settings-ui.md): Plugins and Skills routes, sidebar group switches, project-level skills (`.pi/skills`), the shared `SettingsUi` blocks every settings panel and add pane uses. Files: `app/api/plugins/**`, `app/api/skills/**`, `lib/project-skills.ts`, `lib/skill-roots.ts`, `lib/skill-shadowing.ts`, `components/SettingsUi.tsx`, `components/settings-ui-helpers.ts`, `components/SkillsConfig.tsx`, `components/PluginsConfig.tsx`; also before adding a settings section or add pane.
- [subagents.md](docs/agents/subagents.md): the built-in subagent setting, profiles and their files, run status, completion notifications, the report card that opens collapsed. Files: `lib/subagent*.ts`, `app/api/subagents/**`, `components/AgentsConfig.tsx`, `CustomMessageView` in `components/MessageView.tsx`.
- [background-tasks.md](docs/agents/background-tasks.md): the task monitor — the extension's host interface (channels, leases, sequences, the `closed` frame), the per-session bridge and its lifecycle (**a lease taken with the change listener**: the extension publishes only while a lease is live), the **current conversation's** snapshot (one registry, no project merge), the title-row chip (a glyph and a number) and the two-page card (list, detail with a back control, pages stacked in one clipping box, the log tail, the head's stop-all icon with its confirm strip, frozen stop-all / rerun), the running feed that drives the composer's stop disc and the sidebar's running mark, and what a finished task announces (nothing — the card is where a finished task is read; the conversation's quiet end is the one notification, on the Mac, over push and over ntfy, never printed in the chat, never per machine-woken turn), the one-activation dedupe, the development switches. Files: `lib/background-tasks/**`, `lib/task-completion-server.ts`, `lib/task-completion-server.background-notice.test.mjs`, `lib/rpc-manager-completion-signals.test.mjs`, `app/api/background-tasks/**`, `components/BackgroundTasksPanel.tsx`, `components/TopbarBackgroundTasksButton.tsx`, `components/BackgroundTasksIcon.tsx`, `components/BackgroundTasksRunningContext.tsx`, `hooks/useBackgroundTasks.ts`, `hooks/useBackgroundTasksRunning.ts`, `components/ChatInput.tsx` and `components/ChatWindow.tsx` (the stop control), `components/SessionSidebar.tsx` and `components/MessageView.tsx`, the bridge wiring in `lib/rpc-manager.ts`, the header card in `components/AppShell.tsx`, `.bg-tasks-*` in `app/native-theme.css`.
- [scheduled-tasks.md](docs/agents/scheduled-tasks.md): scheduled tasks (the Scheduled page): the scheduler that runs in the **Pi SDK runtime** (ADR 0008) and the web process's gated fallback, the lease and the slot claim, catch-up and overlap rules, read-only default, the run index that hides runs from the project tree, the server-side notice for a run with no page (push, ntfy, the Mac), the login service that survives a reboot, why shared state is on `globalThis`. Files: `lib/scheduled-tasks/**` (`ownership.ts` the one rule, `in-process.ts` the runtime's runner seam, `service-runtime.ts` the runtime's scheduler service, `runtime-bridge.ts` the web side, `announce.ts` the notice), `app/api/scheduled-tasks/**`, `instrumentation-node.ts`, `runtime/{main,host}.ts`, `lib/runtime-protocol.ts`, `hooks/useScheduledTasks.ts`, `hooks/useScheduledRunNotifications.ts`, `components/scheduled/**`, the Scheduled row in `components/SessionSidebar.tsx`, the page overlay in `components/AppShell.tsx`, `bin/runtime-service.mjs` + `scripts/runtime-service-entry.mjs` + `scripts/lib/runtime-service.mjs` (the login service).
- [resources.md](docs/agents/resources.md): the Resource Management Dashboard — the sidebar row under Artifacts, the `?view=resources` page, and the meters behind it. Three scopes never summed (machine, Next.js process, Pi runtime process), the runtime read over its own `runtime.memory` method because this process's `process.memoryUsage()` contains none of it, every figure carrying `measured`/`estimate`/`partial`/`unavailable` so an uncollected metric is an em-dash and never a zero, the bands classified once in `lib/resource-monitor/thresholds.ts` from the app's existing triggers (`PI_WEB_MEMORY_BUDGET_MB`, the SSE high-water mark and backlog limit, the runtime's heap-pressure water mark), the history ring bounded by count **and** span, one sample per cadence whatever the number of tabs, the page's polling/listeners/in-flight request released on unmount, and the charts as markup so there is no instance to dispose. Watched paths and the Monaco diff **model** count stay unavailable, each with the smallest change that would expose it; the per-session bytes are the runtime's file-size proxy, labelled an estimate. Files: `lib/resource-monitor/**`, `app/api/resources/**`, `components/resources/**`, `hooks/useResourceMonitor.ts`, `lib/server-memory.ts` (the sampler's ring), `lib/runtime-client.ts` (`requestRuntimeMemoryReport`), `lib/editor/diff-editor-registry.ts`, the dashboard block in `app/native-theme.css`.
- [sandbox.md](docs/agents/sandbox.md): the **per-session** macOS Seatbelt sandbox — the Pi SDK runtime worker and everything it starts (MCP servers, plugins, browsers, `bg_delegate`/Fusion/attested Pi children) run **unsandboxed** with normal macOS permissions; there is no `PI_DESK_SANDBOX`, no worker profile, no credential broker fd. The one OS boundary is the per-session executor: the trusted child launcher (`bin/child-launcher.mjs`, the only process invoking `sandbox-exec`, started by `spawnRuntimeWorker` when the per-session policy is strict — Settings → Permissions, default strict) gives each conversation its own composed profile (session base `buildSessionBaseProfile` + per-session layer `buildSessionSeatbeltLayer`) and Seatbelt **inheritance** carries it to that session's shell, tools, and task children. The generated write-centric policy (canonical `/tmp/pi` scratch, named agent-dir allowances, **named extension stores under both HOMEs a sandboxed child gets** — the host HOME in Sentinel-approved Bash and the executor's `<scratch>/home` (`homeExtensionStorePaths` / the session layer's `homeExtensionStores`, so a plugin worker's `~/.context-mode` is writable and the HOME root is not), sensitive read denials, `.env`/`*.pem`/`.git/hooks` write denials, pty allowances, path-anchored sqlite sidecar regexes, **no project-root writes in the base layer**) stays as before; the runtime keeps only the **coordinate strip** (`stripRuntimeCoordinates` / the vendored `hostChildEnv`: stripped Pi-runtime keys, real HOME/TMPDIR). Gate tests: `lib/sandbox/seatbelt-proof.test.mjs` (OS enforcement — never weaken), `lib/sandbox/child-launcher.test.mjs`, `lib/sandbox/sandbox.test.mjs`. Files: `lib/sandbox/**` (incl. `inspect-command-policy.mjs` — the host-mediated `ps`/`top` broker grammar; macOS AMFI refuses execve of the entitlement-gated `/bin/ps`/`/usr/bin/top` from **any** sandboxed process — measured EPERM at execve — so the session's `PATH` shims `bin/ps`/`bin/top` route those invocations over the per-session broker socket, bearer-gated, fixed binary, read-only grammar, bounded output/time; credential read denials are **content-only** (`file-read-data`) so stat/list stay visible, `.env`/`.env.*` contents are regex-denied recursively, and `*.pem`/`*.key` reads are deliberately allowed as ordinary material), `bin/runtime.mjs`, `runtime/start.mjs`, `scripts/runtime-service-entry.mjs`, `lib/mcp-config-read.ts`, `lib/mcp-host.ts`, `lib/mcp-transport.ts`, `lib/rpc-manager.ts` (session registration + strict-policy gate), `packages/pi-background-tasks/src/core/host-env.ts` (+ `dist`).
- [artifacts.md](docs/agents/artifacts.md): inline HTML/SVG/React previews and `:::artifact` blocks, output vs process files on the Artifacts page: what renders where, the sandbox rules and the desktop `about:srcdoc` allowance, the auto-run rule for scripted pages, the bundled React runtime (inlined, because sandboxed frames cannot reach localhost; `npm run preview-runtime` regenerates it), the fix flow and the prompt switch, the cross-session Artifacts page. Files: `lib/artifacts.ts`, `lib/artifact-store.ts`, `lib/artifact-index.ts`, `lib/file-output-role.ts`, `lib/artifact-file-roles.ts`, `lib/artifact-favorites.ts`, `components/artifacts/**`, `lib/html-preview.ts`, `lib/html-preview-stream.ts`, `lib/preview-theme-kit.ts`, `lib/artifact-settings.ts`, `lib/artifact-guide-extension.ts`, `hooks/useArtifactPublisher.ts`, `hooks/useHtmlPreviewFrame.ts`, `lib/preview-runtime.ts`, `scripts/build-preview-runtime.mjs`, `public/preview-runtime/`, `components/Artifact*.tsx`, `components/HtmlPreview*.tsx`, `components/artifact-tabs.ts`, `app/api/artifacts/**`, `is_inline_frame_document` in `src-tauri/src/lib.rs`.
- [remote-relay.md](docs/remote-relay.md): the end-to-end encrypted relay (Noise IK over a dumb relay, phone shell + tunnel service worker, pairing, request mark). Files: `lib/relay/**`, `relay/` (server, Docker), `relay-shell/` (`npm run relay:shell`), `app/api/relay/**`, `components/RelaySection.tsx`, `e2e/relay.mjs`; deploying: [remote-relay-deploy.md](docs/remote-relay-deploy.md). A request carrying the relay mark comes from a paired phone: it is never local (`isLocalRequest`), and local-only routes must ask `isLocalRequest()`, never a loopback Host.
- [client-platform.md](docs/agents/client-platform.md): mobile software keyboard and viewport height, the installed web app's notch and home indicator (`data-standalone-safe-area`), completion sound, the page's service worker in its two builds — production offline (the offline/unavailable fallback pages and their self-heal, the navigation budget) and development push-only (`?v=dev`, so a Home Screen phone can subscribe from `npm run dev`) —, the browser's connection budget and the streams shared across tabs, production `--keepAliveTimeout`. Files: `hooks/useViewportHeight.ts`, `hooks/useStandaloneSafeArea.ts`, the keyboard-open CSS, the installed-app inset block and the phone terminal's input field in `app/native-theme.css`, `public/sw.js`, `public/offline.html`, `public/unavailable.html`, `public/offline-recovery.js`, `components/PwaRegistration.tsx`, `bin/keep-alive.js`, `lib/file-watch-stream.ts`, `lib/file-watch-channel.ts`, `lib/app-events/bus.ts`, `lib/app-events/topics.ts`, `app/api/app-events/route.ts`, `lib/scheduled-tasks/shared-stream.ts`, `lib/fetch-timeout.ts`, `e2e/offline-navigation.mjs`, `e2e/panel-connection-budget.mjs`.

Fork notes:
- [fork-sessions.md](docs/agents/fork-sessions.md): branch summaries, the not-yet-flushed new session, the SDK → wire → client event pipeline, the incremental session scanner, `useAgentSession` guards (request ids, load deadline, streaming seed, render-phase scroll save), compaction / retry / 0.86 events, `isRunning()` and `isIdle`, running-state propagation and reconciliation, session automation, the single-shot composer send, `!command` output, stats, transcript system messages, extension command session actions, the Process details collapse rule and a running turn's live tail, one Edited files card per turn with the live card above the composer, a long prompt's scroll box and its Expand, a file's diff as one session made it (`lib/session-file-diff.ts`), a run that ends on a tool call the model printed as text (`lib/unparsed-tool-call.ts`), and why an assistant reply's content list stays dense (`lib/assistant-content.ts`).
- [fork-models.md](docs/agents/fork-models.md): routed model, cost by model and cache warming, classifier and image models, the four thinking-level states, model defaults, remote provider catalogs (refresh only on request), `enabledModels` minimal edits and `resync`, auth and credential deletion.
- [fork-tools-subagents.md](docs/agents/fork-tools-subagents.md): new-session tool presets and Chat only, exact system prompts through `before_agent_start`, built-in subagents (setting, disabled built-ins, profile files, notifications).
- [fork-files-security.md](docs/agents/fork-files-security.md): security posture (web password, OAuth tokens, preview sandboxes), worktrees and branch switching, the file access allow-list, web password throttling, the one sentence a finished task is announced with (the server alone: `lib/task-completion-server.ts`, shared tag and windows: `lib/notification-tags.ts`, the title of a nameless session: `lib/session-prompt-title.ts`) and the phone pushes.
- [fork-desktop.md](docs/agents/fork-desktop.md): the Tauri shell (desktop token, native menus in Rust, file context menu, window state, tauri plugin version pairing), workspace terminals and node-pty / quickjs staging, Windows overwrite installs, and the payload credential scan that keeps `.pi/mcp.json` out of an installer.
- [fork-ui.md](docs/agents/fork-ui.md): who contains whom in the topbar / chat column / right panel, the header's `[folder] project  [branch|worktree] branch  [clock]  [subagents] ✓ ⚠ ↻` row (desktop and phone) with the worktree glyph's folder rule (the checkout is a linked worktree, `isWorktree` — not a name match against the branch) and the chips' hover lift, the Agents panel as an `.app-menu` card (rounded, shadowed, its layer never scrolls) placed under the count it opens from and centred under the header on a phone (`lib/top-panel-placement.ts`), the composer's branch chip (the name is the switch; worktree from a branch; the second row when the width runs out), the composer's ink alignment and the running-status line's clearance, the composer's per-device copies (one read-only row per other device, docked above the composer; no device edits another's draft), the composer's `+` hub (Compacting, Add files, Side chat, Model, Reasoning, Tools, Session automation) as the row's only control surface, taking an explicit width and opening inside the conversation column, never under the sidebar (`lib/composer-panel-placement.ts`), and the `+`'s red breathing while a compaction runs, the prompt's own box becoming the composer on "Edit from here" (one composer instance in a host node that moves between the dock and the row's `.message-edit-composer`, `placement="inline"`; `components/ChatWindow.edit-composer.test.mjs`, `e2e/edit-composer-row.mjs`), the right panel opening on a terminal, the settings dialog tabs, touch affordances, completion sound, plugins and skills, and the supervisor dot in front of the session title (`components/TopbarSupervisorSwitch.tsx`, `hooks/useConversationSupervisor.ts`, `lib/new-session-supervisor.ts` — the new-session page's choice for a conversation with no id, carried into the record by `/api/agent/new`, `e2e/topbar-supervisor.mjs`), the supervisor's mark after the branch name and on the composer's disc (running: the shield breathes; completed: it stands still; the click opens the evaluator's conversation; the disc's square becomes the shield and Stop's action is never widened — an evaluator is a conversation of its own) (`components/TopbarEvaluatorChip.tsx`, `countEvaluatorRuns` in `lib/session-family.ts`, `components/EvaluatorIcon.tsx`, the `.app-topbar-evaluator*` rules in `app/native-theme.css`), the supervisor's coordinator, its blocked-marker window, its two work watches (a background task with no progress and a subagent with no report back — `backgroundTaskNoProgressMs` / `subagentNoReportMs`, fed by `readBackgroundTaskWatchFacts` in `lib/background-tasks/bridges.ts` and `subagentWatchFacts` in `lib/subagent-runtime.ts`, pinned by the watch cases in `lib/agent-supervisor.test.mjs` and by `lib/supervisor-settings.test.mjs`) and its evaluator store (`lib/agent-supervisor.ts`, `lib/supervisor-settings.ts`, the coordinator cases in `lib/agent-supervisor.test.mjs`, `lib/supervisor-evaluator-store.test.mjs`, the evaluator's answer protocol and its tests (`lib/supervisor-evaluator-run.ts`, `lib/supervisor-evaluator-run.test.mjs`, `lib/supervisor-evaluation.ts`)), and the Task Progress card above the composer (`components/TaskProgressPanel.tsx`, `lib/task-tracker/**`, the `.task-progress-*` rules in `app/native-theme.css`).
- [fork-markdown-editing.md](docs/agents/fork-markdown-editing.md): Markdown All in One — the VS Code extension's behaviour rebuilt natively on Monaco, in layers that never touch the editor: the pure document model, list editing (Enter continuation, empty-item termination, task boxes, adaptive Tab indentation, renumbering **reported in the document's coordinates**), formatting toggles whose caret/token rules unwrap a `**text**` token, headings, the TOC (replaced in place only when the list is anchor-shaped *and* resembles the generated text, so a hand-written list and a save are safe), section numbering, the table formatter (display columns, so CJK and emoji pad correctly), slugify modes, paste-as-link, the `pi.markdown.*` command list as the one source of ids, title keys, chords and tooltips, the Monaco bridge (one `executeEdits` per command = one undo step, Monaco's own `Selection` instances built by the component that loaded Monaco, keystroke fallback to the editor's command, the paste listener in the capture phase, the clipboard handed over and never asked for), the registration gates (language, read-only, and every switch means the key is not registered at all), the toolbar above a Markdown buffer, the switches in Settings › General and the event that re-registers keys across tabs. Files: `lib/editor/markdown/**`, `lib/app-prefs.ts`, `hooks/useMarkdownSettings.ts`, `components/CodeEditor.tsx`, `components/MarkdownToolbar.tsx`, `components/MarkdownEditingSection.tsx`, `components/FileViewer.tsx`, `components/SettingsPanel.tsx`, `app/native-theme.css`, `lib/i18n/messages/**`, `lib/editor/markdown/*.test.mjs`, `components/MarkdownEditorIntegration.test.mjs`.
- [fork-editor-settings.md](docs/agents/fork-editor-settings.md): Settings › Editor — the one entry that owns every Monaco setting, with the Keyboard Shortcuts page and the JSON record inside it. The generated layer is the contract: `scripts/generate-monaco-keys.mjs` reads the key codes, the modifier bits, every command's label and default chord, and the option schema out of the **installed** `monaco-editor`, so a bump moves the pages and `monaco-generated.test.mjs` fails on any drift. The record is three layers (files → language → global → Pi Desk default) with `default: null` meaning "Monaco computes it for this platform", the app's own glob matcher (no dependency), VS Code's `settings.json`/`keybindings.json` shapes, the `-command` unbind (one chord of a command with two), `mod` = `CtrlCmd` and `ctrl` = `WinCtrl`, and the indentation rule in which only a layer that names the indentation keys may write a model. Applying is `editor.updateOptions()` on registered editors kept on `globalThis` — never a recreated editor (cursor, selection, undo and scroll survive), one sync per Monaco module, the app's commands carrying their chords on their `addAction`. Files: `scripts/generate-monaco-keys.mjs`, `scripts/lib/monaco-source-scan.mjs`, `lib/editor/settings/**`, `components/EditorSettings.tsx`, `components/EditorKeybindings.tsx`, `components/EditorSettingsJson.tsx`, `components/CodeEditor.tsx`, `lib/settings-navigation.ts`, `components/SettingsPanel.tsx`, `lib/app-prefs.ts`, `lib/editor/markdown/bridge.ts`, `app/native-theme.css`, `lib/i18n/messages/**`, `lib/editor/settings/*.test.mjs`, `components/EditorSettings.section.test.mjs`.
- [fork-editor-theme.md](docs/agents/fork-editor-theme.md): the one Ayu Monokai palette behind the Markdown preview, the Markdown source, a fenced code block, the source read view and Monaco — role tokens (`--code-*`, `--md-*`, `--editor-*`) declared in both theme blocks of `app/native-theme.css` and never a literal in a component, the Markdown rules (heading amber, keyword bold, string inline code, type links, a comment blockquote behind a keyword rule, amber list markers, the fence on the editor page), why Markdown source needs its own Prism sheet (Prism aliases a heading to `title`/`bold`/`important` and inline code to `keyword`) and why the `token` key stays colourless, the generated Monaco theme (`scripts/build-ayu-monokai.mjs` over the vendored theme, the comment-alpha blend, the bracket and guide colours, the CSS gutter ink), and the `Edit` panel's own markdown ink: the six heading levels read from the text (`lib/editor/markdown-headings.ts`) and painted as line decorations, inline code in the code green (`variable.md`), the outline's rows on the same `--heading-level-*` inks. The checks: `lib/ayu-palette.test.mjs` for the system, `e2e/ayu-theme.mjs` for the picture, `lib/editor/markdown-headings.test.mjs` and `e2e/markdown-editor-ink.mjs` for the ladder and inline code. Files: `app/native-theme.css`, `lib/code-theme.ts`, `lib/editor/ayu-monokai.ts`, `scripts/build-ayu-monokai.mjs`, `vendor/ayu-monokai/Ayu Monokai-color-theme.json`, `components/FileViewer.tsx`, `components/CodeEditor.tsx`, `lib/editor/markdown-headings.ts`, `components/MermaidBlock.tsx`, `lib/ayu-palette.test.mjs`, `lib/editor/markdown-headings.test.mjs`, `e2e/ayu-theme.mjs`, `e2e/ayu-theme.fixture.jsx`, `e2e/markdown-editor-ink.mjs`, `e2e/markdown-editor-ink.fixture.jsx`.
- [fork-memory.md](docs/agents/fork-memory.md) also covers the **runtime process's** memory: `npm run runtime:memory` (and `runtime:status -- --json`) as the runtime's own bounded, authenticated report; why a wrapper's destroy hooks are a list and what one slot cost (every session a runtime ever opened stayed in `__piSessions` after it closed, and both memory valves correctly ignored it); `reapDestroyedRpcSessions()` as the reaper that recognises a **disposed** wrapper by the wrapper and never touches a closing one; `IdleRetentionReason` as the answer to "why is this session loaded" (`browser_listener`, `pending_extension_request`, `queued_composer`, `grace`, `session_file_gone`, ...) counted into `status.sessions.retainedBy`; the allocation-free byte estimator behind every runtime byte bound (`lib/byte-estimate.ts` — UTF-8/V8-aware, node-budgeted, cost **linear in the value**, with the two scaling bugs its tests pin); replay retention as three bounds (count, bytes, per-event ceiling) with delivery kept separate from retention and gaps counted for refused events; the idempotency cache bounded in keys **and** bytes **and** the size of one answer, expired on the beat; the runtime's own idle-sweep clock and the opt-in heap-pressure policy (**off**, heap-only, never RSS, idle sessions only); and that **no maximum RSS is promised**. Files: `lib/byte-estimate.ts`, `lib/runtime-memory-settings.mjs`, `runtime/events.ts`, `runtime/host.ts`, `lib/rpc-manager.ts`, `lib/idle-session-cap.ts`, `bin/runtime.mjs`, `runtime/runtime-memory.test.mjs`, `runtime/replay-pressure.test.mjs`, `runtime/runtime-idempotency.test.mjs`. See [runtime.md](docs/agents/runtime.md) (Memory).
- [fork-memory.md](docs/agents/fork-memory.md): the heap ceiling `bin/server-flags.js` gives every entry point (dev and production), the meter behind `GET /api/agent/debug?memory=1` and `npm run memory:bench`, when a wrapper is released (idle timeout, a page's release on switch, the viewer release, the byte budget), the read-only view cache's heap budget, and the pruner contract every long-lived cache signs up to, the live append path as a deferred projection of the session entry (the gated `message_end`, `entryIds` pairing, the fetch routes), delta tool updates with per-connection baselines and a per-event payload budget that says what it cut, and the loaded window that slides (head eviction, the fetch watermark, protected navigation rows) with collapsed content released back, in **rows and in bytes** (`LOADED_WINDOW_MAX_BYTES`, a payload estimator keyed by message identity, the wider budget while a navigation is in flight); Monaco document models are a refcounted, LRU-parked registry keyed by the **tab** with the tab list as the closer (`lib/editor/model-registry.ts`, and the editor is born on its temporary model on purpose — `e2e/editor-document.mjs` measures why); the directory listing cache has a TTL **and** an LRU bound; the preview band is a measured 800 px and its answer belongs to one element. Files: `lib/editor/model-registry.ts`, `lib/file-listing-cache.ts`, `hooks/useNearViewport.ts`, `e2e/editor-model-lifecycle.mjs`, `e2e/near-viewport-band.mjs`, `bin/server-flags.js`, `scripts/dev-server.mjs`, `lib/server-memory.ts`, `lib/client-memory.ts`, `lib/cache-registry.ts`, `lib/idle-session-cap.ts`, `lib/rpc-manager.ts`, `lib/session-reader.ts`, `lib/deferred-message-content.ts`, `lib/tool-update-delta.ts`, `lib/event-payload-limit.ts`, `lib/content-retention.ts`, `lib/chat-lazy-load.ts`, `lib/agent-event-stream.ts`, `app/api/agent/[id]/events/route.ts`, `app/api/agent/[id]/release/route.ts`, `app/api/sessions/[id]/entries/[entryId]/**`, `components/MessageView.tsx`, `components/ChatWindow.tsx`, `hooks/useAgentSession.ts`, `scripts/memory-bench.mjs` (`--wire` measures the live path). Files: `bin/server-flags.js`, `scripts/dev-server.mjs`, `lib/server-memory.ts`, `lib/client-memory.ts`, `lib/cache-registry.ts`, `lib/idle-session-cap.ts`, `lib/rpc-manager.ts`, `lib/session-reader.ts`, `app/api/agent/[id]/release/route.ts`, `hooks/useAgentSession.ts`, `scripts/memory-bench.mjs`.
- [fork-chat-workspace.md](docs/agents/fork-chat-workspace.md): the non-project Chats section, the hidden `chat-workspace` cwd and `workspaceKind` identity, project-workbench suppression, and the server-enforced chat policy (skills and MCP yes; no file, shell or other extension tools; no context files), the two ways a chat asks for the computer (a refused shell, and a reply that names an installed extension's tool the chat does not declare), text attachments, and continuing a chat in a project. Files: `lib/chat-workspace-policy.ts`, `lib/chat-shell-block.ts`, `components/ChatShellPrompt.tsx`, `components/ChatWindow.tsx`, `app/api/sessions/[id]/chat-access/route.ts`, `hooks/useChatAccess.ts`, `lib/chat-file-access.ts`, `lib/chat-settings.ts`, chat wiring in `lib/rpc-manager.ts`.

### AgentSession lifecycle (`lib/rpc-manager.ts`)
- One `AgentSessionWrapper` per session id, keyed in `globalThis.__piSessions`
- `globalThis` survives Next.js hot-reload; plain module-level Map does not
- Idle timeout: 10 minutes. Concurrent `startRpcSession()` calls share a single start Promise (`globalThis.__piStartLocks`)

### Hard rules
Each one undid a real regression; the linked note has the reasoning.
- **`pi-desk-conf.json` stays tracked repo-root config; never move it, never put a secret in it.** The owner runs local AI models only, so the file is versioned beside the code and sessions read and write it (`git status` shows preference edits as ordinary config diffs). Never relocate it to a private directory and never store credentials in it. Keep every `updatePiDeskConfigSync` **writer** a web-process API route (the historical EPERM came from the retired strict-sandbox worker; the rule is kept so config writes stay in one process and sandboxed session executors — which deny agent-dir-root writes — never own the file). Runtime code reads the config freely; it never writes. Pinned by `lib/pi-desk-config/store.test.mjs`. ([settings-ui](docs/agents/settings-ui.md))
- Never stage a file the task did not touch; never push `main`.
  Section 6 of the notes above is the rule: commit the verified
  work and `git push -u origin <branch>` after every pass.
- An assistant reply's content list stays dense. The chat walks it with `for…of`/`.some`/spread, which do not skip holes, so one empty slot throws `undefined is not an object (evaluating 'block.type')`. `normalizeToolCalls` fills every message entering client state and `updateContentBlock` keeps the streaming entry dense; the collectors guard with `fillContentGaps` (`lib/assistant-content.ts`). Never write `content[i] =` on a reply and never iterate raw content in a new consumer. ([fork-sessions](docs/agents/fork-sessions.md))
- `AgentSessionWrapper.isRunning()` ORs in `inner.isIdle === false`; dropping it evicts wrappers mid-retry. ([fork-sessions](docs/agents/fork-sessions.md))
- Never assign `agent.state.systemPrompt` (a getter since pi 0.86). Exact prompts go only through `lib/exact-system-prompt.ts`; do not add a second path. ([fork-tools-subagents](docs/agents/fork-tools-subagents.md))
- `useAgentSession`: keep the monotonic request ids, `fetchWithRetry` for the session load, `seedStreamingSnapshot()`, the render-phase scroll save, and the `sessionHookMountedRef` re-assert before `maintainEventsConnected()`. ([fork-sessions](docs/agents/fork-sessions.md))
- A live row's entry id is its address. `entryIds` is parallel to `messages`, and the id of a row that **replaced** the list's last row (the delivered copy of the composer's optimistic prompt) goes into the array's tail slot, never into the id queue. A queued id with no row of its own is taken by the next live append, so every live row after it is addressed by its neighbour's entry: the thinking card names a user entry, the route answers 404 four times, and the card prints "Thinking content unavailable" under a complete reply of a session that is still running (Fork and "Branch in new chat" take the wrong entry the same way). The queue is a ref, so it outlives every window the page replaces **wholesale**: `resetLiveEntryIds` is called beside every `setEntryIds` that replaces the array (a session switch, the view cache's fast path, a session reload, a 404), and the bubble a rejected send takes back drops the id it queued (`dropQueuedLiveEntryId`) — one surplus id left on a new window shifts every live row of the conversation the reader just opened. Pinned by `hooks/useAgentSession.live-entry-ids.test.mjs`. ([fork-memory](docs/agents/fork-memory.md))
- A row's deferred content is read by (session, entry), and both halves come from one window: `historySessionId` (the session the history window was read for) is the row's address, never the shell's `session?.id`. The shell keeps ChatWindow mounted across a session switch, so the prop names the session being opened while the rows on screen are the ones being left; a thinking card that opens by rule in that window asked the next session's file for an entry only the previous one carries — four 404s, a console warning, and "Thinking content unavailable" under complete reasoning. Pinned by `hooks/useAgentSession.history-owner.test.mjs`. ([fork-memory](docs/agents/fork-memory.md))
- **A queued prompt that the server claims must land in the transcript.** The composer's tray is
  the server's queue, so the page learns of a claim only from `composer_queue_update`: a *shrinking*
  pending list re-reads the session (`loadSession`, no loading state) in that frame, and the
  `message_end` of a **user** row is never dropped by the run's late-event guard — a queued prompt
  drained while the event stream was closed names its entry on a page that has not marked the run
  active. Dropping it is the report "the session took my queued prompt and the conversation shows
  nothing until I reload"; a delivery whose key is already the last row takes the tail slot, so the
  row the file carries is never printed twice. Pinned by
  `hooks/useAgentSession.composer-queue.test.mjs` and `hooks/useAgentSession.live-entry-ids.test.mjs`.
  ([fork-sessions](docs/agents/fork-sessions.md))
- The composer's queued tray and its steering queue open and close on the previews' curve
  (`ComposerPrepareRow`, `.composer-outbox-prepare` / `.composer-queue-prepare`), and a row of a tray
  that stays open has its own clip (`.composer-outbox-row-clip`): queueing a prompt, **Send now**,
  and deleting a row fold the space they take instead of shoving the transcript by it in one frame.
  The `-12px` that merges the tray into the card's top lives on the row and only while it is open, so
  the dock-joining selector is `.composer-device-copies + .composer-outbox-prepare`; a closing ghost
  carries the row's words and height and **no controls**. ([fork-ui](docs/agents/fork-ui.md))
- The composer sends exactly one `onSend` per submit; a second raw send restores the text into the box. ([fork-sessions](docs/agents/fork-sessions.md))
- Do not re-add the legacy `auto_compaction_*` event cases or a manual DeepSeek xhigh clamp. ([fork-sessions](docs/agents/fork-sessions.md))
- `enabledModels`: never compare patterns as strings, never assume `provider/*` covers a provider, never rebuild the list from `getAvailable()`; every toggle is a minimal edit and only `resync` repairs entries. ([fork-models](docs/agents/fork-models.md))
- Provider catalogs refresh over the network only when the user presses "Refresh catalog". ([fork-models](docs/agents/fork-models.md))
- Credential deletes go through `removeStoredCredentialIfType()`, and both provider lists refresh after any auth change. ([fork-models](docs/agents/fork-models.md))
- Built-in subagent profiles (including the restricted `background-task` shell worker) are switched off by name in `disabledBuiltIns`, never copied out to a `.md`; keep `SUBAGENT_NOTIFICATION_PREFIX` in code. ([fork-tools-subagents](docs/agents/fork-tools-subagents.md), [subagents](docs/agents/subagents.md))
- Never give one iframe both `allow-scripts` and `allow-same-origin`; keep `SERVE_EXT_TO_MIME` in `getServeMime`. ([fork-files-security](docs/agents/fork-files-security.md))
- **The per-session Seatbelt profile is the security boundary; the runtime itself is unsandboxed.** The runtime worker is always spawned as a plain process through `spawnRuntimeWorker` (`bin/runtime.mjs`, `scripts/runtime-service-entry.mjs`) — never under `sandbox-exec`, and never weaken `lib/sandbox/seatbelt-proof.test.mjs` / `lib/sandbox/child-launcher.test.mjs` to make a profile change pass. The trusted child launcher is the only process that invokes `sandbox-exec`, and it must stay unsandboxed (Seatbelt restrictions accumulate through inheritance): every session executor gets its own composed profile, and a session operation whose executor cannot be launched fails closed — never an unsandboxed local fallback. Credentials need no broker: the runtime reads the real agent-dir files and MCP/plugins/Pi children run as ordinary host processes; children keep the **coordinate strip** (`stripRuntimeCoordinates`, vendored `hostChildEnv`) — the app's Pi runtime socket/token/Git-bearer keys never enter a child env. Patch `src` **and** `dist` of the vendored background-tasks package. ([sandbox](docs/agents/sandbox.md))
- Manual-code OAuth handshake tokens are `crypto.randomUUID()`. The auth throttle stays global, and its reset window stays longer than the max delay. ([fork-files-security](docs/agents/fork-files-security.md))
- No literal `homedir()` in session-scanner fs calls; use `userHome()`. ([fork-sessions](docs/agents/fork-sessions.md))
- The sidebar's project-root report to the shell is keyed on a content-stable list (`useStableList`) and the shell compares the roots by content, returning the previous array. Keying that report on the project list the sidebar rebuilds every render is a render loop — every shell render reports, every report renders the shell (React's "Maximum update depth exceeded", measured at one report per shell render). Pinned by `components/SessionSidebar.projects-report.test.mjs`, `hooks/useStableList.test.mjs` and `e2e/sidebar-project-report.mjs`. ([sessions](docs/agents/sessions.md))
- Native-dialog routes (`/api/desktop/*`, `?type=import`) require the per-process desktop token; never a static token or User-Agent check. `read-images` derives its cap from `MAX_ATTACHED_IMAGES`. ([fork-desktop](docs/agents/fork-desktop.md))
- Open local paths with `explorer.exe` on Windows, never `cmd.exe /C start`. ([fork-desktop](docs/agents/fork-desktop.md))
- Native popup menus are built in Rust (`show_popup_menu`); do not go back to the JS `Menu` API. ([fork-desktop](docs/agents/fork-desktop.md))
- `tauri-plugin-*` crates and `@tauri-apps/plugin-*` packages stay on the same minor; fix drift in `Cargo.lock`, never by pinning npm down. ([fork-desktop](docs/agents/fork-desktop.md))
- Window state flags are `SIZE | POSITION | MAXIMIZED`; never `VISIBLE` or `DECORATIONS`. ([fork-desktop](docs/agents/fork-desktop.md))
- After an SDK bump run `npm run desktop:prepare && npm run desktop:verify`; never hard-code a nested staging destination; keep all three Windows `node_modules` guards. ([fork-desktop](docs/agents/fork-desktop.md))
- The staged payload must carry no `.pi/`, no `Bearer ak_`, no armoured private key and no `src-tauri/target` leftover: `outputFileTracingExcludes` is inert on Windows, so the load-bearing defence is the pre-trace cleanup plus the throwing scan in `scripts/prepare-desktop.mjs` (`scripts/packaged-payload.mjs`). ([fork-desktop](docs/agents/fork-desktop.md))
- The background-task bridge takes its **lease with the change listener** (`ensureLease`): the extension publishes a change frame only while a lease is live, so a client that leases on its first read is a listener that never hears anything — the header's chip sat at `0` until the card was opened. The `subscribe` answer's counts go to `onCounts` listeners: that is the chip's first paint. **A finished background task pops no notification** — the card is where it is read, and `noteBackgroundTasksSettled` opens a quiet window and sends nothing. The browser plays no completion tone for a background run either: the page's tone belongs to a delivered notification (the open session's finished reply, a surfaced dialog, a scheduled run's notice), so `SessionSidebar` carries no sound prop and `components/SessionSidebar.test.mjs` fails if one returns. The **conversation** finishing is the announcement: a run of a conversation with background work is kept and said when the conversation goes quiet, with the kept run's start and the ending run's end (`CONVERSATION_QUIET_MS`, `quietTick`, `noteConversationRunSettled`), and the "has background work" test needs all four of `backgroundTasksRunning`, `backgroundTasksObservedIn` (the gate, which outlives the running index's news), `backgroundWorkStarted` (the run called `bg_run` — **or a `codemode` script whose code names `bg_run`, or a `ctx_execute` with `background: true`**: a task started from inside a script has no tool event naming it, and the build that started that way was the run the announcer spoke finished, 01a282a4) and `composerWorkPending` (the composer tray's live queue — a run that ends with prompts queued has not finished the job; `noteComposerWorkPending` re-arms the window when the tray drains by deletion). **The cached running count is never the last word: every announce/quiet decision takes `max(fresh, cached)`** — `readBackgroundTaskCountsFresh` asks the bridge's registry directly (bounded by `BACKGROUND_TASK_READ_DEADLINE_MS`, falling back to the cache, repairing the index as it answers), because the index records what frames said and a late lease answer used to erase it: the bridge's `applyCounts` **writes its `(activationId, revision)` watermark beside the record** (the guard existed, the write did not, and the late-lease test passed vacuously asserting on the same tick the lease promise resolves — a bridge test that answers a request must await the answer), and a first lease refused with no `ready` frame behind it retries on `LEASE_RETRY_DELAYS_MS`, because a bridge that never leases decides notices from "nothing running". The tool call is the signal that cannot be late, and a notice kept for a run that starts a task is never said on that run's end. A run this conversation asked for is always announced; a turn the extension woke to hand in a result never announces itself. `sent.push` is `delivery.sent > 0` and the server's log names every channel and every refused endpoint: three silently swallowed channels are how "no Safari notification" became unauditable. ([background-tasks](docs/agents/background-tasks.md))
- **A finished background task ends the turn it wakes.** `isMessageGroupAnchor()` treats the extension's
  `background-task-notification` as a turn anchor, exactly as it treats a subagent completion: a turn's
  report is its last answer *inside its anchors*, so the report a conversation ends with stays on screen
  and the run the notice wakes is a turn of its own. Without the anchor the woken run's short reply became
  the turn's answer and the report the reader came back for folded into a collapsed Process details card
  ("the final report collapsed after the background tasks finished"). The notice still draws nothing — the
  card reports it — and `startsTurn()` in `lib/session-reader.ts` walks an older page back to the notice,
  never below it. Pinned by `lib/message-display.test.mjs`, `lib/session-reader.pagination.test.mjs`,
  `components/ChatWindow.process-details.test.mjs`. ([background-tasks](docs/agents/background-tasks.md), [sessions](docs/agents/sessions.md))
- **A confirmed `BLOCKED` carrying its own next step is the authority to stop the stuck thing — the worker's run, the silent background task, or the child that will not report — by the id the trigger named.** The old gate ("the app can prove this shell command has no bound") is gone: it was read from the call's `timeout` argument, so a hung script, a request that never returns and a tool waiting on input all looked bounded, the judge confirmed the blocker, and nothing happened. `CONTINUE` is the veto; no instruction means no stop; the budgets are per conversation (`PI_WEB_SUPERVISOR_MAX_ABORTS`, `PI_WEB_SUPERVISOR_MAX_WORK_STOPS`); a task is stopped through its bridge and a child through `abortSubagent` (a raw abort strands the parent's report); the coordinator's row carries `stopped` so the conversation says what it ended. Pinned by the stop cases in `lib/agent-supervisor.test.mjs` and `lib/supervisor-notice.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- **Test Mode overlays the supervisor's thresholds at five seconds; it never rewrites the saved ones, and it stamps every action `Test`.** `supervisorTestMode` (`off` / `standin` / `judge`) is read at the point of use through `getSupervisorTimeoutsForTestSync()` — `lib/agent-supervisor.ts`, `lib/rpc-manager.ts`, `lib/background-tasks/bridges.ts` — never from the saved record, so Off puts the reader's patience back. The work-watch floor drops from 15s to 1s only while the mode is on (a 5s window watched on the task card's 15s poll never fires). `standin` replaces only the model's round-trip: the evaluator session, the pair, the row, the delivery and the stop are the real ones. The mode is read once per intervention, and the operator's kill switches (`PI_WEB_SUPERVISOR_MAX_ABORTS=0`, `PI_WEB_SUPERVISOR_MAX_WORK_STOPS=0`) are never lifted. The rehearsal is legible where it is read: `standin` writes what was asked and what it answered into the evaluator's **real** session (custom type `pi-web:supervisor-test-verdict`), every sentence it produces opens with "the app answered in place of the evaluator model", the coordinator's row carries `testMode` and wears the `Test` plate, and the evaluator's row keeps a `· Test` title for the life of the pair — a `BLOCKED` that reads as a model's considered judgement is a fact the reader carries away wrong. The evaluator's brief also states the coordinator's powers **as they are** (no `unboundedCommand` gate; a silent task and a silent child are stoppable): a judge told its verdict is inert answers `CONTINUE` out of caution, which is the supervisor switched off in prose. Pinned by `lib/supervisor-test-mode.test.mjs`, the Test Mode cases in `lib/agent-supervisor.test.mjs`, `lib/supervisor-settings.test.mjs`, `lib/supervisor-notice.test.mjs`, `app/api/supervisor/test-mode/route.test.mjs`, `components/SupervisorSettingsSection.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- **A finished conversation asks the supervisor, and the checkpoint is the prompt's release, never
  `agent_settled`.** The coordinator (`lib/agent-supervisor.ts`) never re-asks on a timer of its own —
  a run's end records an **owed** check and waits for the next checkpoint, which is what keeps the
  supervisor out of the middle of work. So the wrapper must ask at every moment the conversation becomes
  able to take a prompt, through `noteConversationQuiet()` (`onConversationQuiet`): `finishPrompt` when
  `pendingPromptCount` hits 0, `compaction_end` with nothing parked, and the end of the turn a finished
  task woke. `agent_settled` fires **before** the RPC prompt that started the run settles, and that
  prompt's admission keeps `isRunning()` — and so the supervisor's `canSend` — true through the whole
  settle broadcast; the check is refused there as "cannot take a prompt". A session with subagents or
  background tasks gets asked again by their frames, a plain session has no frame that will ever arrive,
  and its owed check stayed owed for the rest of the session: "the supervisor is on, the session
  finished, and the supervisor didn't come out". And `noteSupervisedRunEnd` is asked **before**
  `takeSubagentReportRun`'s early return, because a report run is a real turn of the parent conversation
  — skipping the call for it left a subagent-driven conversation owing no check at all. ([fork-ui](docs/agents/fork-ui.md))
- **The wake branch's skip is the announcer's, never the supervisor's.** The run a finished task woke
  ends in the wake branch of `notifyAgentRunComplete`, skips the completion listeners (the card is
  that turn's announcer) — and used to skip supervision with them. The wake run is very often the
  last run there ever is (answer the finished build, start the rebuild, end with "I'll continue when
  the notification arrives"), its end was only a checkpoint for older runs' checks, and when those
  ends were swallowed by the report-run gate nothing was owed: the supervisor never asked (measured
  on `01a27b67`: no supervision sentence — armed, deferred, skipped, expired — in the runtime log
  for the session's whole life). The branch arms the run's own facts through `onWokenRunSettled` →
  `noteSupervisedRunEnd` before the quiet checkpoint; announcements stay skipped, the work gate
  defers the check to the task's settle frame, no settle frame means the work watch escalates.
  Pinned by `lib/rpc-manager-woken-run-supervision.test.mjs` and the `coord-bg-started` deferral
  sentence in `lib/agent-supervisor.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- **The recovery-attempt number counts the prompts the worker was sent, never the run-ends the
  coordinator judged.** The `attempts` store is written by `deliverSupervisorFollowUp` as the send is
  taken (`noteSupervisorAttemptDelivery`) and handed back when the send rejects, so the retry re-sends
  the same number; `decideSupervision` only **peeks**. The old counter incremented at every judged
  marker-less run-end and never gave it back — a subagent's report run, a background task's woken run,
  a scheduled check superseded by the next worker turn, a check dropped by `finishSupervision` — and
  the first recovery prompt a conversation ever received read "attempt 4 of 8" (measured on
  `01a26ecb`). Pinned by the attempt cases in `lib/agent-supervisor.test.mjs`.
- **The host supplies Task Progress policy only — it never creates, replaces, or advances a plan from a prompt.**
  The plan is model-owned: `TASK_TRACKER_GUIDANCE` tells the model it creates plans with
  `update_plan` and advances them with `advance_task`, and host reminders and staleness rows are
  display-only; a restored model-authored plan stays untouched until the model updates or clears it,
  and a simple request leaves the panel empty on purpose. The retired shape is history, not contract:
  the host used to derive a one-task starter at every `before_agent_start`, and that event also fires
  for `triggerTurn` custom messages (a subagent's report, a background task's completion wake) with no
  `prompt` at all, so the empty placeholder starter ("New task / Complete the requested task") stamped
  `updatedAt: now` beat the real plan in every merge (`freshestTaskPlan` prefers the newest) — the
  report that the panel "suddenly changes from 6 steps to one step" mid-run. A woken run
  (`messageType === "custom"`), a coordinator prompt and a blank send therefore change nothing: the
  host touches no plan at any prompt. `isSupervisorContinuationPrompt` (the one predicate over the
  "Pi Supervisor" prefix) is consumed by the wrapper's run-starter gate in `lib/rpc-manager.ts` — a
  coordinator prompt is never read as the reader's response. Pinned by the model-ownership cases in
  `lib/task-tracker/extension.test.mjs` ("a new request never creates or replaces a task plan on the
  host", "no agent stop reason creates or completes task steps").
- **Task Progress must not become a repetition loop.** The identical-resend guard in `lib/task-tracker/extension.ts` answers the first two resends of the published plan (“Task plan unchanged” / “Repetition loop: arrived N times”) and stops: the **third** and every later identical resend is a terminal refusal — one constant sentence (no counter to complete), `isError: true`, `terminate: true`, so the agent loop ends after the batch. Session `01a2b475` measured the old shape: a quantized local model resent one plan ~45 times in ~3.5 minutes, each call answered with a counter that grew by one, the growing number being the sequence the model kept completing; and every Task Progress nudge beat (the 6/18/36 ladder) re-armed the loop by demanding the exact call the tool refused. Only the user’s abort ended the run. So no Task Progress reminder fires while the resend loop is armed (the `context` handler gates on `identicalPlanResends >= 2`), and the ladder resumes on the first real plan change. Never answer a repetition with a changing success-shaped sentence, and never ask the model for a plan call the host is refusing. Pinned by the loop cases in `lib/task-tracker/extension.test.mjs` (“the third identical resend is a terminal refusal”, “no Task Progress reminder fires while the identical-resend loop is armed”).

- **A flip of the supervisor switch is an event, not only a new value — and the runtime has to be told.**
  Reading the switch live is what makes a flip change a conversation's *next* decision, and a conversation
  that has **already finished** has no next decision waiting: the coordinator only ever acts at a
  checkpoint another event made. So `POST /api/sessions/ui-state` (`set-supervisor`) also tells the
  runtime over `session.supervisorChanged`, and `noteSupervisorSwitchChanged(sessionId, on)` arms the
  check now (off still drops a scheduled one). Two halves, both needed: a supervision entry used to be
  born at a run's end, so `lib/rpc-manager.ts` registers a live conversation's host when the wrapper is
  born (`registerSupervisedHost`), and the flip travels the wire because the state file is written by the
  web process and read by the runtime only at a decision. And the dot's own flip is `!on`, the inverse
  of what the reader **sees** — `!enabled` reads the empty state as "on" and mutes the conversation the
  reader was switching on with the first click of a page whose read had not landed. Pinned by
  `runtime/supervisor-switch.test.mjs` (the real host's dispatch), `lib/agent-supervisor.test.mjs` and
  `hooks/useConversationSupervisor.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- **A run's markers are decided at that run's end, ahead of the at-work, max-wait and `canSend` gates.**
  `[PI_SUPERVISOR_COMPLETE]` / `[PI_SUPERVISOR_BLOCKED]` is a fact about the run that printed it, and the
  worker has stopped: the completion is recorded, and the blocked marker opens the reader's
  `blockedWaitMs` window and then the independent evaluator, at that instant. Only a **continuation** —
  the prompt the supervisor sends back — waits for the conversation to be able to take it. Deferring the
  marker was the report "I set *Blocked marker: wait for user* to 300 seconds, forced a worker to end on
  the marker, and no evaluator session opened": a conversation's background-task count is published only
  while a lease is live, so a count left non-zero by a dead lease is never taken back, and the owed check
  waited for a frame that could not arrive. `supervisorMarker()` is the one classifier, and every way the
  blocked window ends is a log sentence (evaluator opened, switch off, marker gone, evaluator already
  running). Pinned by the blocked-marker cases in `lib/agent-supervisor.test.mjs`, whose fake clock
  carries `blockedWaitMs` so a test never reads the machine's Settings. ([fork-ui](docs/agents/fork-ui.md))
- **The supervisor's evaluator store is a function on `globalThis`, never a Map, and its failure path
  returns, never throws.** `supervisorEvaluatorSessions.has(…)` throws `…has is not a function` in the
  `catch` that reaps a timed-out evaluator start (the session is never shut down, its caches are never
  dropped, the escalation dies as `evaluator failed: …`) and in the wrapper's release
  (`releaseSupervisorEvaluator`). Pinned by `lib/supervisor-evaluator-store.test.mjs`; `tsc --noEmit`
  named all three sites. ([fork-ui](docs/agents/fork-ui.md))
- **One evaluator session per worker session, for the worker's whole life, and the pair lives on disk.**
  Worker A1's evaluator is A2; A1 blocks again, the same A2 is asked; worker B1 has its own B2. The
  in-process `supervisorEvaluatorSessions()` map holds only the **live wrapper**: it goes with the worker
  (the ten-minute idle timeout, the memory valve, a page's release on switch) and with the runtime's
  restart, so the map alone is the report "every time the worker session blocked, there was a new
  evaluator session" — two `Evaluator · blocked` rows around one worker. The pair is recorded
  in `<agentDir>/pi-web/supervisor-evaluators.json` (`lib/supervisor-evaluator-store.ts`, the
  `lib/allowed-roots.ts` shape): an escalation resolves the recorded evaluator's transcript **by its id**
  first, falls back to the recorded path, and reopens it with `startRpcSession(id, file, …)`. Write the
  record when the evaluator is **taken** (not after the brief answers), mint a session only for a worker
  with no record or a transcript the reader deleted, keep the record at `releaseSupervisorEvaluator`
  (that releases the wrapper, not the pair), take the record and the evaluator's file only with the
  worker (`lib/session-delete.ts`), bound the file by the oldest `updatedAt`, and title the row once at
  its birth. Pinned by `lib/supervisor-evaluator-record.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- **The supervisor's evaluator is a kept session, and its decision is the coordinator's to carry into the
  worker's conversation.** It starts
  with no `sessionDir`, so its transcript lives under `sessions/<cwd>` like any session: release shuts it
  down and leaves the file, and the row is named `Evaluator · blocked|stalled` once, at the
  row's birth (its first
  message is the whole inspection brief), and it **folds under the worker it judges**, not a row beside
  it: `attachSupervisorEvaluatorRelations` stamps the row with
  `relation: { kind: "evaluator", parentSessionId }` from the record file in `GET /api/sessions`,
  `isHiddenRelation` counts that kind (family, fold, pin, delete cascade, no completion notice, hidden
  from the Tasks calendar), and its leading glyph is the shield of `components/EvaluatorIcon.tsx`, never
  the subagent robot. A temporary folder deleted at release is the report "the
  evaluator session disappeared by itself" — nothing outside the sessions root is ever listed. `CONTINUE`
  sends the worker **nothing** (no prompt built, no steer; the evaluator's `note` goes to the runtime's
  log). A confirmed `BLOCKED` is acted on, twice over, in the worker's conversation: the coordinator appends
  a display-only row of its own (`lib/supervisor-notice.ts`, `triggerTurn: false`) **and** gives the worker
  the evaluator's `prompt` **verbatim** as its next prompt (`deliverEvaluatorInstruction`, framed by the
  coordinator, armed as a `pendingContinuation` when the conversation cannot take it). A verdict that named
  no `prompt` is the row alone, and the coordinator's own boilerplate stays forbidden: the injected "you are
  blocked, do the rest and ask me one question" prompt was the report "this coordinator prompt is
  unnecessary, remove it, don't send it" — it restated the worker's own reply to it in the coordinator's
  words. The row states the **delivery** (`sent` / `queued` / `none`) and is appended **before** the prompt
  goes out, so the state is read at that instant and recorded in `details`: pi defers a custom message
  appended mid-run to that turn's end, and a row that claims a send the coordinator will not make is worse
  than no row. Pinned by the evaluator cases in `lib/agent-supervisor.test.mjs` and
  `lib/supervisor-notice.test.mjs`.
  ([fork-ui](docs/agents/fork-ui.md))
- **A verdict belongs to the conversation, never to the wrapper that asked for it, and no wrapper lifecycle
  event may drop it.** The coordinator used to act only when the entry it escalated from was still in the
  supervision store, and `releaseSupervisedSession` deletes that entry when the wrapper goes (a page's release
  on switch, the 5 s grace, the idle timeout, the memory valve) — while an evaluation takes tens of seconds.
  Seven evaluator rows on disk, not one coordinator row in a worker: the reader who opened the evaluator's row
  cancelled their own verdict. So `runSupervisorEvaluator` **re-resolves the entry by session id** at the
  verdict (a reopened conversation is answered by the host that lives now, a closed one by
  `appendSupervisorNoticeToFile`, which appends the same `custom_message` to the session file and drops the
  caches that name it), and `releaseSupervisedSession` keeps the entry, marked `closing`, for exactly the
  length of the evaluation, releasing it in the verdict's `finally`. Never delete a supervision entry while
  its evaluator is in flight, and never read a released wrapper as a closed conversation. Pinned by the notice
  cases in `lib/agent-supervisor.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- **An evaluator's run is never closed with its worker.** A wrapper's `shutdown()` ends in the SDK's
  `dispose()` → `agent.abort()`, so closing a **running** evaluator is an abort, not a hand-over: every
  evaluator row ended "interrupted" at its last tool result with no verdict, and the gesture that ended it
  was opening the row — the page leaves the worker, its 5 s release grace runs out, the worker's `destroy()`
  calls `releaseSupervisorEvaluator`, and that killed the evaluation the reader had just opened. The pair's
  record is dropped on every path, and a running evaluator is closed by its own settled run
  (`noteSupervisorEvaluatorRunSettled`, asked in `notifyAgentRunComplete` **before** the
  `suppressCompletionNotifications` return — an evaluator sets that flag, so it never reaches
  `onAgentRunComplete`), with a bounded timer and its own idle release behind it.
  ([fork-ui](docs/agents/fork-ui.md))
- **The coordinator reads an evaluation at the evaluator's run end, and the prompt it sends is the
  evaluator's own text.** `send()` resolves at *admission*, not at the end of the run that answers, so
  reading the evaluator's transcript after it reads a transcript whose answer has not happened: a real
  escalation sent the worker its coordinator prompt **0.107 s** after the evaluator's session was created
  ("The evaluator's read of why the run needed ending: The evaluator printed no answer."), while the
  evaluator's own `BLOCKED` verdict with its own `prompt` was written 2m32s later, unread, so the
  worker obeyed text nobody had read its transcript for. `lib/supervisor-evaluator-run.ts` is the
  protocol: an inspection already in flight is finished **first** (the brief goes in as a `prompt`,
  never a `steer` — steering into a running evaluation returns the *previous* trigger's verdict), the settle
  arm (`noteSupervisorEvaluatorSettleArms`, from `notifyAgentRunComplete`) is created **before** the brief,
  and the answer is read from the entries **after** that boundary. An answer that is not there is
  `{ kind: "none" }`: nothing is sent and nothing is ended. There is no default instruction in the
  contract any more — coordinator-written advice presented as the evaluator's is the report "the
  prompt provided by evaluator is different from the prompt sent by coordinator". Pinned by
  `lib/supervisor-evaluator-run.test.mjs` and the stop cases in `lib/agent-supervisor.test.mjs`.
  ([fork-ui](docs/agents/fork-ui.md))
- **An evaluator's inspection is bounded by a total cap, not one settle round, and a stalled run is
  escalated again after a no-verdict.** A local model reading a 3.9 MB worker transcript took 15m26s
  (`01a2ae2e`) and 26m (`01a2acde`) for one inspection: the protocol's single 600 s settle bound abandoned
  both mid-inspection and answered `{ kind: "none" }`, so each evaluator's `BLOCKED` verdict — written
  minutes later, with its own next step for the worker — was never read, while the worker sat in one model
  request for 3h12m (`01a2acd0`). `awaitSettle` re-arms the settle report while the run is in flight up to
  `maxWaitMs` (six rounds), and a round that ends with the run over **reads** the verdict it wrote. The
  liveness notice is one-shot per run, so a no-verdict re-asks on `STALL_EVALUATION_RETRY_MS`
  (`scheduleStallRetry`), bounded by `evaluatorAttempts`, and the expiry of an armed instruction on a
  **live hung** run hands the condition back to that retry — taking it back with nothing behind it is what
  ended supervision of a hung run. Never re-arm for a released wrapper: `closeClosingEntry` must close the
  entry the reader left. Pinned by the slow-inspection cases in `lib/supervisor-evaluator-run.test.mjs` and
  the stall-retry / expiry cases in `lib/agent-supervisor.test.mjs`.
  ([fork-ui](docs/agents/fork-ui.md))

- **The evaluator escalation budget is 38, it belongs to Settings, and a conversation served by a local
  model server is exempt from it.** `supervisorMaxAttempts()` answers, in order: the operator's
  `PI_WEB_SUPERVISOR_MAX_ATTEMPTS` kill switch, the number saved in Settings › Pi Supervisor
  (`supervisor.limits.maxAttempts`, written only by `/api/supervisor/limits`), then
  `DEFAULT_SUPERVISOR_MAX_ATTEMPTS = 38`. The old 8 were spent by the clock, not by judgement, on
  this machine's loopback model server — one evaluator inspection of a large transcript measures
  minutes — and a budget that runs out is a hung worker left unsupervised. The exemption is granted by
  the wiring in `lib/rpc-manager.ts` from the conversation's **own model endpoint**
  (`isLocalProviderModel`: loopback, private/Tailscale, or a known local server with no endpoint
  recorded) and read at each escalation, so a model change mid-conversation changes the rule; a host that
  grants no capability is **remote** and keeps the budget. Never assume locality (an assumed local endpoint
  mutes supervision on a hosted conversation) and never add a second budget. Pinned by
  `lib/local-provider-model.test.mjs`, the exemption and budget cases in
  `lib/agent-supervisor.test.mjs`, `lib/supervisor-settings.test.mjs`,
  `app/api/supervisor/limits/route.test.mjs` and `components/SupervisorSettingsSection.test.mjs`.

- **The supervisor's continuation is delivered once: an accepted send is measured by the user entry it
  produces, and a checkpoint that finds the armed instruction already in the transcript consumes it — never
  sends it again.** `host.send` resolves at prompt admission, and the accepted send's user entry lands in the
  transcript milliseconds later. The accepted-not-appended check re-arms an instruction the worker was owed
  (the 01a279d4 loss fix), and the same race in the other direction — the append lands **late** — left the
  re-armed record flushed at the next quiet checkpoint, 21 ms after the end of a run the first copy had just
  woken: worker 01a27b67 received the byte-identical evaluator instruction twice (11:08:10.493 and
  11:08:20.699) and the attempt ledger counted two. The framed text is the coordinator's alone to write, so
  a user entry carrying it is an earlier accepted send of the same record: `deliverPendingContinuation` asks
  `promptAccepted` **before** sending and consumes the record when it answers true. A transcript that never
  carries the prompt is re-sent as before — nothing is lost, nothing arrives twice. Pinned by the
  swallowed-send and late-append cases in `lib/agent-supervisor.test.mjs`.
  ([fork-ui](docs/agents/fork-ui.md))
- **Supervision is conversation work for the announcer, and the coordinator's continuation run announces nothing on its own.** A finished run of a conversation whose supervisor owes a check, has a follow-up on its timer, is mid-delivery, sits in the blocked window, has an evaluator running, has an instruction armed, or is reviving the closed conversation is **kept, not announced** (`supervisionWorkPending` on `globalThis`, consulted by `announceRunEnd`/`quietTick`/`noteConversationRunSettled`/`flushHeldCompletion`; `skipped: "supervision-pending"`; `DEFERRED_NOTICE_MAX_WAIT_MS` is the cap that never swallows it). The coordinator's prompts arrive through the same `send` as a reader's, and every `send` looked like a fresh task: each recovery attempt printed its own notification (measured on 01a29402: run ends → notify; attempt 1 runs → notify — "the notification pops out earlier even if the session is still running, and many times for one running session"). The wrapper latches `runIsSupervisorContinuation` at the send and routes that run to the wake branch at `agent_start` — the task-woken rule — so the notice is one, spoken at the verified end, spanning the prompt to the last supervised run. A run ending **on** the completion marker is never delayed (the marker is consumed at the run's end, the gate answers false). Pinned by the supervision cases in `lib/task-completion-server.test.mjs`, the probe cases in `lib/agent-supervisor.test.mjs`, and the continuation case in `lib/rpc-manager-completion-signals.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- **A `lib/*.ts` module in a test's import chain imports its siblings with the `.ts` extension.**
  Extensionless specifiers resolve in the app (Turbopack) and in the Pi runtime (`runtime/resolve-hook.mjs`),
  and **not** under the test command `node --experimental-strip-types --test`, where the whole test file
  dies at `ERR_MODULE_NOT_FOUND` and the feature ships with zero tests running — exactly how the
  blocked-marker escalation reached the user with its own tests in the tree and never executed. When a test
  file fails to load for a specifier, fix the specifier on the chain, never the assertion. The same chain
  loaded by the runtime keeps working, because the hook widens Node's resolver for the app's own modules.
- A page's long-lived SSE streams are the browser's whole connection pool (six per origin over
  HTTP/1.1). App-wide news rides the one `pi-web:app-events` stream (`lib/app-events/bus.ts`,
  `app/api/app-events/route.ts`) and one repository's Git watchers share
  `pi-web:git-events:<cwd>` (`components/git/git-api.ts`); a new panel's news is a topic on
  those, never a stream of its own. Every read that drives a visible loading state goes through
  `lib/fetch-timeout.ts` (`PANEL_READ_TIMEOUT_MS`) with the caller's translated message: a
  request queued behind the streams has no server to time it out, so the tree sat at "No files
  found" and the Git panel at "Reading the branches…" for one to three minutes (measured).
  Pinned by `e2e/panel-connection-budget.mjs`, `lib/app-events/bus.test.mjs`,
  `lib/fetch-timeout.test.mjs`. ([client-platform](docs/agents/client-platform.md))
- **Every SSE response sizes its queue in bytes and bounds it** (`lib/sse-backpressure.ts`).
  A `ReadableStream` queue is unbounded — `highWaterMark` only makes `desiredSize` go
  negative, never `enqueue` — and a stream built without a queuing strategy reports a
  **frame count** off a default of 1, so byte arithmetic becomes frame arithmetic. Measured:
  4,069,908 live `system / JSArrayBufferData` (5.9 GB, average 1.4 KB, the largest in
  identical pairs — one encoded frame per subscriber), repeated `SIGABRT`, and
  `streams.queued` reporting **0 bytes** because the bucket summed only the agent streams
  (`listAgentEventStreams`), which were zero at the time; the valve had nothing to release.
  The retention probe named the site on a live server: the **app-events** route's
  `TextEncoder.encode`, **841 MB live at `ratio 1.0`** — 556,714 frames of 1,511 bytes, all
  reachable — over 100 unmetered streams, while the one guarded route (the agent event stream)
  sat at `ratio 0.70` on a tenth the bytes. Six routes and the file/Git watch streams
  enqueued with no guard at all, and the file serve poured `fs.createReadStream` into a web
  stream with no `pause()`/`pull()`, copying every
  chunk off the fs Buffer (the pairs). `createSseWriter()` drops the frames a later frame
  repeats above the high-water mark, ends the stream at the backlog limit with
  `controller.error` (a graceful `close()` is swallowed by the response pipeline and leaves
  the socket — the zombie stream, #923) and releases the route's publishers once; a file, Git
  or scheduled notice is bounded, never dropped. The page streams report their queue
  (`registerPageStream(label, meter)` → `listPageStreamQueues()`) so `streams.queued` covers
  every SSE backlog — the same 100-stream population measured **4.7 MB** after the fix, where
  it grew 841 MB before it — a store the meter cannot name is a store the valve cannot
  release. The
  tool for a leak of this shape is a `WeakRef` retention probe over the inspector: the
  sampling heap profiler does not see external ArrayBuffers (it sampled 59 MB while
  `arrayBuffers` grew 100 MB). Pinned by `lib/sse-backpressure.test.mjs`.
  ([fork-memory](docs/agents/fork-memory.md))
- A portalled menu (`AppPopoverMenu`, opened from the tab bar's `+` and the file list's `Open Project/Folder`) wears `z-index: var(--z-popover)`, never the Git context menus' `70`. Those two are drawn *inside* a panel's stacking context, where 70 orders them against their own panel's siblings; `AppPopoverMenu` is portalled to `document.body`, where the right panel is 100 from 960px up and the sidebar is 200 — on 70 the menu painted under the panel that opened it and every row was unreachable. Pinned by `e2e/popover-menu-layer.mjs` (hit-test at a row's centre, plus a demoted pass) and `components/TabBar.open-menu.test.mjs`.
- AI Merge refuses the states it must not enter **before** `git merge` runs, by name (`AgentMergeFailureReason`): a merge, rebase or cherry-pick already in progress, a detached HEAD, the same branch, a source ref that is gone, uncommitted tracked changes. Inferring them from `MERGE_HEAD` *after* git ran is what opened a session prompted to finish "the merge the app just started" inside a merge it never started. A clean merge is verified as a merge commit (`rev-list --parents`) and pushed only when an upstream exists. A conflicted merge is left mid-merge and handed to a session created by id (`lib/ai-merge-session.ts`) — never through the composer's `pendingAutoPrompt`, which could leave no session, no error and a mid-merge tree. The app never runs `git merge --abort`, `reset --hard`, a discard, or a force-push.
- A folder the app granted for browsing is remembered, not just held in memory. `allowFileRoot()` writes its grants to `<agentDir>/pi-web/allowed-roots.json` (`lib/allowed-roots.ts`) and re-reads them at the next start, because the panel's tabs and folder are restored from the browser while an in-memory grant dies with the server: that pair is the restored tab printing `Access denied` after a reboot for a file that opened fine the day before. Never make a grant memory-only again; the one run-only grant is a directory link's "Allow browsing" approval, through `allowFileRootForRun()`, and it stays a run's choice. A tab refused after a restart is a lost grant, not a broken viewer — fix the grant, never widen the allow-list to the disk. Pinned by `lib/allowed-roots.test.mjs`. ([files-and-access](docs/agents/files-and-access.md))
- A project's identity is its canonical path (`projectKey`), never its display name, and the folders the user opened are persisted in `pi-web:added-projects`: the sidebar's list is derived from sessions on disk and `Open Folder` creates none, so an adopted folder that was not written down disappeared at the next restart. A project row validates through `/api/cwd/validate` before switching and is pruned when the folder is gone.
- **The runtime socket is keyed by the state directory and the project root together, and a socket a live listener answers is never unlinked** (`lib/runtime-endpoint.ts`: `socketNameFor`, `socketHasLiveListener`, `socketOccupantReason`; `bin/runtime.mjs` refuses to spawn over a live listener). Keyed by the root alone, two checkouts with different `PI_CODING_AGENT_DIR` shared one socket, each read "no endpoint record" in its own directory, and the second bind stole the first one's address: two `pi-desk-runtime` processes, every web call answered `unauthorized`, the sidebar reporting no conversations, the task card and the composer reporting bare 500s. A runtime never binds over a live listener, and `unauthorized` closes the transport and re-reads the record — a client left `connected` to a socket it cannot open wedges every route, because `connectRuntime` short-circuits on that state. Runtime outages answer through `lib/runtime-http.ts` (503 and the runtime's sentence; `useAgentSession` reads the body, not the status), and `/api/sessions` serves the disk list with `runtimeAvailable: false` rather than failing the sidebar. Pinned by `runtime/runtime-ownership.test.mjs`, `lib/runtime-endpoint.test.mjs`, `lib/runtime-http.test.mjs`, `app/api/agent/tasks/route.test.mjs`. ([runtime](docs/agents/runtime.md))
- **A client that hung up never ends the Pi SDK runtime.** Node's HTTP server detaches its own socket
  error handling the moment a connection upgrades, so every socket `runtime/gateway.ts` takes over is
  guarded (`guardSocket`, `pipeUpgradePair`), and `runtime/crash-policy.ts` tolerates a connection-level
  fault (`ECONNRESET`, `EPIPE`, `ECONNABORTED`, `ENOTSOCK`, `ERR_STREAM_*`, Node's bare `read ECONNRESET`)
  as a logged, counted, rate-limited line while the daemon keeps serving; every other exception stays
  fatal with its crash report. The read side (`read ECONNRESET at TCP.onStreamRead`) and the write side
  (`write EPIPE at afterWriteDispatched`, a pipe writing into a socket whose peer is gone) are one class
  on one pair: guard only one side and the process dies on the other. The measured outage was one browser tab: `FATAL Error: read ECONNRESET at
  TCP.onStreamRead`, exit 1, every session in the process ended, and the parent-death watch stopped the
  Next.js server with it. Never give a socket in the runtime process no owner, and never widen the
  tolerated list (`ECONNREFUSED` and `EAI_AGAIN` are excluded on purpose: they name a missing handler).
  Pinned by `runtime/gateway-socket-resets.test.mjs` and `runtime/crash-policy.test.mjs`.
  ([runtime](docs/agents/runtime.md#what-ends-the-process-a-client-that-hung-up-is-not-a-crash))
- **The Pi SDK runtime is the user's daemon: no install, no web restart and no guard stops it.** It is
  ended by the user (`npm run dev:stop`, `node bin/runtime.mjs stop`, `runtime.shutdown`, SIGINT/SIGTERM)
  and by its own crash. The measured hazard is real — a live Node process holds no fd on a module source
  it already compiled, so after `npm ci` the runtime keeps answering `/health` from memory, `lsof` shows
  nothing deleted, and the damage appears only at a lazy `import()` (measured: `Cannot find module
  …/@earendil-works/pi-ai/dist/api/openai-completions.js` from `openai-completions.lazy.js`) — but the
  first fix for it (retire the runtime on the second drift sighting) was the worse outage: the user runs
  `npm ci` many times a day, and their log shows the runtime stopping with **six agent runs active** over
  rewrites that changed nothing (npm's receipt `434098 bytes` at every boot, a new inode each time).
  So the fingerprint (`node_modules/.package-lock.json` inode **plus its sha256 bytes**, size, app
  version; the `node_modules` directory's inode and the receipt's mtime move for reasons that change
  nothing, so neither is compared) **classifies** the rewrite instead of killing anything: identical bytes
  → `severity: "none"`, the guard re-baselines and stays quiet (this is the common case); moved bytes or
  a moved app version → `degraded` on `/health`/`/status` with the sentence naming `npm run dev:stop`,
  while **every call the process can serve from the tree it booted from keeps being served** — drift is a
  report, never a gate, and `runtime_shutting_down` belongs to a shutdown. `ensureRuntime` adopts a live
  runtime, drifted included (`{ adopted: true, installDrift }` + a log line + `runtimeLaunchLine`), and
  never replaces one; a runtime with **no** stamp is *unknown*, never stale. Moving the daemon to a new
  tree is a user command, and `npm run ci:safe -- --stop-runtime` is the only install that asks. Never a
  signal, never an unlink, never a bind over a live listener. `lib/runtime-install-stamp.mjs` is the one
  implementation. Pinned by `lib/runtime-install-stamp.test.mjs`, `runtime/runtime-install-guard.test.mjs`,
  `runtime/runtime-ownership.test.mjs`, `scripts/reinstall-deps.test.mjs`. ([runtime](docs/agents/runtime.md#the-install-tree-npm-ci-under-a-live-runtime))

- **The scheduled-task clock has one owner, and it is the runtime.** A task and a Send Later prompt fire
  in the Pi SDK runtime process, which is why they survive a web restart; the web process runs the
  fallback clock **only** as `lib/scheduled-tasks/ownership.ts` decides (`PI_SCHEDULER_OWNER=runtime|web|auto`,
  `PI_WEB_DISABLE_SCHEDULER=1`), and `instrumentation-node.ts` boots `startScheduledTaskBridge()` — never
  `startScheduler()`. A second, ungated web scheduler is a duplicate clock; a runtime that starts its
  scheduler before it owns the endpoint record is a retiring process holding the lease. Events cross as
  `scheduled_task_event` frames and are re-emitted on the bus every page already uses — a route, hook or
  component that learns the scheduler moved is the regression. **The finished run is announced by the
  scheduler's process** (push, ntfy, the Mac, in the machine's language) after taking the exclusive
  per-run claim (`store.claimRunNotice`), and the event is marked `announced: true` **before** it is
  published: a page that shows a marked event raises the notice twice, and a claim taken after the SSE
  listeners run arrives too late to be seen. The login service (`npm run runtime:service`) starts a
  runtime; it never kills, unlinks, or replaces one (AGENTS §7). Pinned by
  `lib/scheduled-tasks/ownership.test.mjs`, `runtime/scheduled-service.test.mjs`,
  `runtime/scheduled-boot.test.mjs`, `lib/scheduled-tasks/announce.test.mjs`,
  `lib/scheduled-tasks/runtime-bridge.test.mjs`, `scripts/runtime-service.test.mjs`,
  `components/fork-extractions.test.mjs`. ([scheduled-tasks](docs/agents/scheduled-tasks.md),
  [ADR 0008](docs/adr/0008-scheduled-tasks-in-the-runtime.md))

- **A task that started a dev server leaves nothing running.** Stop the server, then
  `npm run runtime:stop` for a runtime the launcher line says the task **started** — the runtime is
  `detached`, so killing the server, Ctrl-C, an HMR restart, and a closed shell never reach it: every
  task that verified behavior in the app left another runtime holding sessions. A runtime the launcher
  line says it **adopted** is
  the user's daemon and is never stopped by an agent, and `pkill`/`killall`, a deleted endpoint
  record, and an unlinked socket are never cleanup: only `bin/runtime.mjs stop` stops a runtime, and
  only its own checkout's. Verify with `npm run runtime:status` and name the outcome in the report.
  Pinned by `scripts/agent-runtime-hygiene.test.mjs`. ([runtime](docs/agents/runtime.md#who-stops-it-an-agents-teardown), §7)

- **The push fan-out accounts for devices, and it never deletes subscriptions over a network outage.**
  The subscription store is an install history (Safari mints an endpoint per install, per origin, per
  token rotation), and the append order put the dead head first: measured 37 subscriptions, the
  socket-layer failures burning the batch budget so the live device at the tail was never asked, and
  every failure logged with an empty message tail. So: the batch asks **freshest-first**
  (`lastSuccessAt`/`addedAt`), every send stamps the ledger, a socket-layer dead subscription is
  pruned at `PUSH_MAX_FAIL_STREAK` **only on a batch that had at least one success** (a batch that
  reached zero devices is this machine's network — pruning that deletes every device over one VPN
  outage), the store caps at `PUSH_MAX_SUBSCRIPTIONS` and login/relay-bound rows are never evicted,
  one browser owns one subscription (`deviceId`), and the per-device line names the socket code
  (`pushFailureCause` — never an empty `: `). Pinned by `lib/web-push.test.mjs` and the mac clause
  by `lib/task-completion-server.test.mjs` / `lib/local-notification.test.mjs`.
  ([background-tasks](docs/agents/background-tasks.md), [fork-files-security](docs/agents/fork-files-security.md))

- The right panel belongs to no conversation. It is never closed by anything but its own
  controls (the topbar toggle, the strip's `×`, the backdrop, `⌘\`) — not a session pick,
  not a project switch, not a chat, not a narrow viewport, not closing the last tab; every
  one of those auto-closes was removed. Its content is its own record,
  `pi-web:panel-workspace-v1` (`lib/panel-workspace.ts`, `hooks/usePanelWorkspace.ts`):
  open, expanded, `panelCwd` (the file list's folder) and `gitCwd` (the Git view's own
  repository), the file tabs **with their view mode, word wrap and scroll**,
  the shells, the file list, the Git view, the columns and the tab order, read once at
  mount and written on change (debounced, with a max wait and a `pagehide` flush — a
  reload runs no React cleanup, so a report that waits for unmount is lost). `panelCwd` is
  the panel's folder: the file list and a new shell follow it, and only the
  panel's `Open Project/Folder` moves it — `handleCwdChange`, `handleSelectSession`,
  `handleNewSession` and opening the panel never do, **and a folder picked in the file list
  switches no session** (`adoptProjectFolder` does not call `handleNewSession`). The Git
  view reads `gitCwd`, **its own** folder: the file list's project pick never switches the
  checkout the reader has open, and the Git view's repository/worktree switcher never
  moves the tree — one shared folder made one click move a panel view the click never
  named. A file menu's "Show File Git History" is the one gesture that
  carries both, because it names a file in the tree; the same menu's "Git Blame" opens
  the file's GitHub blame page in the browser (`lib/git/github-url.ts`) and moves no
  folder. Both folders are probed through
  `/api/cwd/validate` before their view reads
  it (`panelFolder`/`gitFolder` gate them): the server's allow-list knows sessions, project roots and
  validated picks, and a panel-only folder is in it only after that probe — an unprobed
  folder is the tree that sat at "No files found" after a reload. `FileViewer` reports its
  mode, wrap and scroll **as the reader moves them** (reporting only from the unmount
  cleanup is what turned word wrap off on every reload). `useDesktopWorkspaceTabs` keeps
  only which chat to reopen. Opening the panel opens the panel, nothing else.
- The chat's "Load earlier messages" sentinel is asked of one function, `loadOlderPage`,
  and it is triggered from three places: the IntersectionObserver (a *crossing* into view),
  a re-check after every page that lands or window that grows, and the reader's click on
  the row (it is `role="button"`, and `{ force: true }` skips the in-view measurement and
  the latch). A prepended page often leaves the sentinel
  visible — visible before, visible after, no crossing, no observer callback — and the row 
  that says "Load earlier" then sits in front of the reader doing nothing, which is the 
  report that scrolling up did not load the previous content. The same row goes dead two 
  other ways, and both are the same report: a sentinel that **opens over rows the tab 
  already holds** above the rendered window (`hasEarlierMessages` false, `startIndex > 0`) 
  must *reveal* them with `getNextVisibleCount(visibleCount)` — the reveal is checked 
  before the has-more guard, and the sentinel element is **state**, so the observer is 
  pointed at the element that is on screen (a plain ref mount moves no dep, so the 
  observer never watched it). One token is asked once per 
  page load (`olderAskRef` — a cursor for a fetch, the window for a reveal): a page that 
  came back with no rows leaves the cursor where it was, and a re-check loop that kept 
  asking it would hammer the server for an answer it 
  already gave — but the latch **must be released when a page lands on the cursor it 
  asked from** (`loadContext` answers falsy on a throw, on a request a concurrent reload 
  made stale, on an unmounted hook; it can also return a page whose cursor did not move). 
  A latch that outlived those left the sentinel ignoring every scroll-up for the rest of 
  the session, which is the report that scrolling up many times never loaded the previous 
  content; `OLDER_PAGE_RETRY_MS` bounds the re-ask. Pinned by `components/ChatWindow.scroll-anchor.test.mjs`. ([fork-memory](docs/agents/fork-memory.md))
- **The older-history row is a decision, a right, and a cursor — never three hand-written copies.**
  The report this pins: "in some completed sessions scrolling up many times loads nothing, and
  switching to another session and back makes it load" — the switch is ChatWindow's render-phase
  identity reset, and every state that can make the row inert lives in it, so a switch was the only
  escape. (a) The ask is `planOlderAsk` (`lib/history-page-control.ts`): the reveal of rows this tab
  holds above the window is decided **first**, and only while it can do something — at
  `MAX_NAVIGATED_LOADED_MESSAGES` growing the window is a no-op, so a reveal that returns early
  there mutates nothing forever and never fetches the page the server would answer. (b) Paging is
  an **owned** right (`createOlderPageLock`), not a boolean cleared in a `finally` that runs only
  when the request settles: `loadContext` is bounded by `fetchWithRetry` **and**
  `readJsonWithDeadline` (headers-then-silence is the starved HTTP/1.1 case), the ask hands it an
  `AbortController` fired by the switch and the unmount, `release(token)` is a no-op for a
  non-owner, and a reader's click reclaims a hold older than `OLDER_PAGE_LOCK_STALE_MS`. The
  sentinel, the scroll-restore walk, the search jump and `ConversationFind` share that one right,
  each released in a `finally`. (c) The row renders only when some ask can reach something
  (`canRenderOlderSentinel`): the sliding window must never claim "older exists" without the
  watermark to fetch with (`cachedHistoryFlags`, `setHasEarlierMessages(Boolean(nextCursor ?? …))`),
  because that pair round-trips through the view cache and a `revisionUnchanged` read keeps the
  cached window, so the dead row returns on every visit. **A settle is an arm**: a page discarded
  as stale, timed out, failed or empty changes no dep of any trigger, the reader parked at the top
  produces no intersection crossing, and every later scroll-up meets silence — `olderSettleSeq` is
  bumped by every settle and is a dep of both triggers; never remove it. Pages and replacement
  reads keep **separate** staleness counters (`contextPageIdRef` / `contextLoadIdRef`) plus the
  session generation. Pinned by `lib/history-page-control.test.mjs`,
  `lib/fetch-timeout.test.mjs`, `components/ChatWindow.scroll-anchor.test.mjs`,
  `components/useAgentSession-session-isolation.test.mjs`. ([fork-memory](docs/agents/fork-memory.md))
- **A page the reader scrolled up for is rendered in the commit that prepends it, and the
  published cursor is a row the window holds.** Eviction is from the head, and after a prepend the
  head *is* the page that just arrived, so a window grown in a later commit watches the retention
  effect drop the page it fetched: `loadContext`'s `onLanded(rows, pageBytes)` fires in the same
  batch and `ChatWindow` grows the window by `landedRowsToRender` (an ordinary page whole, a page
  over the byte budget only the rows that fit — the byte trim's floor *is* the rendered window).
  And the cursor the eviction effect publishes is `keptOldestEntryId` — the oldest row that
  survived — never the fetch watermark: `?before=X` answers the ancestors strictly before X, so a
  watermark older than the kept head skips the rows between them for good. Measured on a 1266-entry
  session with 347/411/311/192-row whole-turn pages against a 600-row cap, that pair is the report
  "the earliest turns with their thinking and tool calls, and the first prompt, never load; scrolling
  up many times jitters and loads nothing; switching away and back shows them" (the switch restores
  the view-cache snapshot and a grown per-session `visibleCount`, so the pages accumulate). At
  `MAX_NAVIGATED_LOADED_MESSAGES` with nothing hidden, `planOlderAsk` says **done** and
  `canRenderOlderSentinel` draws nothing — a page there is the page the trim cancels, and rows past
  the ceiling belong to a navigation. A page whose published cursor came back to the asked cursor is
  counted as a settle with no progress, so the row spends `OLDER_PAGE_NO_PROGRESS_AUTO_ASKS` instead
  of refetching one page per cooldown; a click (a force ask) still goes through.
  Pinned by `lib/chat-lazy-load.test.mjs`, `lib/history-page-control.test.mjs`,
  `hooks/useAgentSession.test.mjs`, `components/useAgentSession-session-isolation.test.mjs`.
  ([fork-memory](docs/agents/fork-memory.md))
- The conversation header's responsive rule is keyed to the header's **measured** width,
  not the window's: AppShell's `ResizeObserver` on `topBarRef` sets `data-compact` at
  `MOBILE_MAX_WIDTH`, and `.app-topbar[data-compact="true"]` carries the phone's *spacing*
  (the row stays on one line inside the 48px bar, the title cap and the action padding
  tighten, the labels ellipsize). Narrow changes the space and never which controls are
  there: the branch, the project chip and every action stay in the header with the same
  click and the same tip. **The header has no project list on any device** — the phone's
  project chip used to open the sidebar's whole list (measured: 22 folders, taller than the
  screen) under a label the row had cut to one letter, and a tap beside the branch name
  produced a screen-covering menu; projects are switched in the sidebar and in the Git
  panel's repository switcher, and the header's chips are the `Path`/`Branch` tips on a phone
  exactly as on a desktop. The row's labels give way in order — the **branch** absorbs the
  shrink first (`.app-topbar-branch--chip { flex-shrink: 4 }`, shrink weighting never
  intrinsic size, so the row cannot overflow) and the project keeps its name; a label cut to
  one letter is what made the two chips unreadable next to each other. Pinned by
  `components/git/panel-reports-2.test.mjs` and `components/AppShell.worktree-project.test.mjs`.
  The window is not the header: an open right panel leaves a 1500px window with a ~500px
  header, and the chips that cannot shrink (clock, subagent counts, tasks, context ring)
  spilled past the title column and clipped the actions.
- A header **tip** sits at a fixed spot under the label it explains, so its entrance rises and
  fades and never scales: `.app-topbar-tip` has its own `app-topbar-tip-in` / `-out` keyframes
  (a `translateY`, `--tip-origin-x`, `--tip-shift`) and must not adopt the shared `app-pop-in`,
  which scales from `top center` — the tip's own edges swept outward as it grew and the context
  panel, the row's last control on a phone, "pops out and then moves left slightly". Placement
  is asked of the tip's **layout box** (`offsetWidth`/`offsetHeight` in `components/TopbarTip.tsx`),
  never of `getBoundingClientRect()`: a rect taken mid-animation is a narrower box than the tip
  is, so the viewport clamp is computed from the wrong width and the panel slides when the
  animation finishes. The placement follows the tip on a `ResizeObserver` (its `Window` row can
  arrive after the open) and the anchored edge — `origin: "left" | "right"` — is what a width
  change keeps in place. Pinned by `components/git/panel-reports-2.test.mjs`.

- **The Monaco parking lot bounds its documents *and* its parked words.** `MAX_INACTIVE_MODELS = 24`
  bounds live models; `MAX_PARKED_BYTES = 8 MB` bounds the text kept for the documents whose
  models were given back, and it is met only by copies the shell has accounted for —
  `reportEditorDocumentText(key, { dirty, shellHoldsText, diskBacked })`, answered by
  `AppShell` for every editor tab from `tab.dirty`/`tab.draft`/path. A clean disk-backed
  file's words belong to the disk and a dirty file's belong to the tab record, so those parks
  keep **no copy** (a day of reading files costs zero parked text); a document the shell has
  not accounted for is an **original**, and the budget never buys its bytes by emptying it —
  the overflow is published as `parkedProtectedBytes`. Text is accounted at 2 bytes per
  character everywhere (a JS string is UTF-16): counting characters claims half of what a
  cache holds, in the registry, the listing cache and the thinking cache alike. The directory
  listing cache gained the same second bound (`MAX_CACHED_LISTING_BYTES = 4 MB`, LRU past it,
  a folder larger than the whole budget returned to the caller and **not** kept).
  Pinned by `lib/editor/model-registry.test.mjs`, `lib/file-listing-cache.test.mjs`,
  `lib/content-retention.test.mjs`, `e2e/editor-model-lifecycle.mjs`.
  ([fork-memory](docs/agents/fork-memory.md))
- The editor's **model is the document while the reader types**. A `value` prop whose
  `contentSource` is the one the editor already applied is an older snapshot of text the
  model owns, and it must never write the model (`lib/editor/document-sync.ts`). Writing
  the document in the middle of typing is how `test` became `tset` and `tst`: the
  replacement deletes keystrokes, `editor.setPosition` restores a caret the older text has
  no column for, the next character lands inside the word, and the auto-save writes the
  truncated buffer it was just reported. `FileViewer` moves `contentSourceSeq` on an
  accepted read and nowhere else — typing, a save's settle and a clear of the draft do not
  move it — so the first read, a Reload, a watcher's change and a tab's document still
  reach the editor. Pinned by `lib/editor/document-sync.test.mjs` and
  `e2e/editor-typing-sync.mjs`. ([editors-and-search](docs/agents/editors-and-search.md))
- Settings › Editor is **one** entry, and the keyboard and the JSON are pages inside it; a second sidebar entry for the shortcuts is the regression `components/EditorSettings.section.test.mjs` pins. The option ids, key words, command labels and default chords come from `scripts/generate-monaco-keys.mjs` over the **installed** `monaco-editor` — never hand-write a Monaco list, and any narrowing of it needs a sentence in `EDITOR_OPTION_EXCLUSIONS`. After a Monaco bump run the generator and read the drift. `CodeEditor.tsx` creates its editor from `editorOptionsOf(readEditorSettings(), scope)` and has no hard-coded option block and no `editor.addCommand`: options reach a live editor through `updateOptions` (a recreated editor loses cursor, selection, undo and scroll), a language/files indentation layer is written into **that file's model** while the editor options carry only the **Global** layer's indentation (in the standalone build an editor's options become the page's shared configuration and the model service applies it to every model — measured: two editors fight and the last writer wins for all files), the registration answers the model service's own write by re-asserting the layer's numbers on `model.onDidChangeOptions`, and a layer that is taken away hands the model back with `model.detectIndentation(defaults)`. Keybinding rules are the user's entries only (Pi Desk's and the Markdown commands carry their chords on their `addAction` registrations, and a duplicate rule of equal weight makes the winner the mount order), and storage goes through `lib/editor/settings/store.ts` under `pi-web:editor-settings` / `pi-web:editor-keybindings`. The 45-line option block that left `CodeEditor.tsx` is kept as a **parity table** in `lib/editor/settings/catalog.defaults.test.mjs`: `automaticLayout`, `renderLineHighlight`, `renderControlCharacters`, `bracketPairColorization.enabled`, `multiCursorModifier` and both `editor.unicodeHighlight.*` switches all drifted during the transfer and are pinned there (the first stops an editor in a resizing panel from following its width, the last pair paints look-alike squiggles on every CJK file). The page-scoped sync handle is not an editor's to release: `syncMonacoWithEditorSettings` returns one stop per Monaco module, and an editor's teardown that calls it unsubscribes every editor still open. `e2e/editor-settings.mjs` measures all of it in a live Monaco, on a Linux and a Mac page. ([fork-editor-settings](docs/agents/fork-editor-settings.md))
- **The Diff pane's pair answers a line number the text has given up with its last line.**
  Monaco computes the diff in its worker, so the change list the widget paints lags the text
  by one computation, and the pane's right column is a buffer the reader types in: a delete
  that takes the tail away leaves a short model while the list computed for the **old** text
  still names lines the file gave up. The widget's change gutter renders from that list —
  `EditorGutter.render` → `getBottomForLineNumber(mapping.modified.end - 1)` →
  `getLineMaxColumn(line)` — and
  `TextModel` throws `Illegal value for lineNumber` inside the observable transaction that
  renders the pane: in a development build the throw escapes Monaco's observer and the reader
  meets a crash overlay over the diff they were editing, in a production build the observer
  files it as a constraint and the change toolbar silently stops updating. Monaco guards the
  range's **start** (`startLineNumber <= lineCount`) and leaves its **end** unguarded, so
  `guardDiffModelLineReads` (`components/monaco-diff-models.ts`) clamps the pair's documents
  at the one place they are born — **both** sides, because the pane writes a refetched baseline
  into the left document under a live diff too. The guard is an own property of the instance,
  never `TextModel`'s prototype: the `Edit` panel's models keep the strict answer, so a bad
  line number in the app's own code stays the bug it is. Pinned by
  `components/monaco-diff-models.test.mjs` and the `?big=1` tail-delete pass of
  `e2e/file-diff-edit.mjs`, which runs the real widget on a development bundle (a production
  bundle files the throw as an observable constraint, so the crash only shows in development).
  The guard is not a `getLineCount()` race to be won: the clamp reads the count at the call, so
  it answers about the text the document has **now**. ([editors-and-search](docs/agents/editors-and-search.md))
- The header's **word-wrap toggle answers in both directions**. `CodeEditor`'s `wordWrap` prop is three-state: `true` writes Monaco's `wordWrap: "on"`, `false` writes `wordWrap: "off"`, and only `undefined` (a caller with no wrap switch of its own) says nothing and leaves the Settings › Editor record in charge; `FileViewer` always hands over a definite boolean, so the header owns the open tab's wrap in `Edit` exactly as CSS owns it in `Source`. An `off` that "says nothing and hands the record its value back" is the bug: a reader whose record sets `editor.wordWrap: "on"` clicked the button and every click, on and off alike, left the prose wrapped — the button's light moved and the text did not — while `Source` kept wrapping the whole time because CSS never asked the record. Pinned by `e2e/editor-word-wrap.mjs` with the fixture's `?record=on` pass. ([editors-and-search](docs/agents/editors-and-search.md))
- The panel's tab list is wider than its editors: a terminal tab carries the shell's cwd
  as its `filePath` and the Git view carries the project. `renderPanelGroupBody` gates the
  text viewer on an **editor** tab (`editorTab` — no `kind` plus a path, or `kind ===
  "untitled"`) and refuses a shell tab through the `shellTab` gate *before* that branch;
  a shell is mounted by the column that holds its tab (`.panel-terminal-host`, hidden when
  the column shows another tab), never by a layer under the columns, which is what makes
  `Split Right` work on a terminal tab; the viewer's dirty
  report goes through `onDirtyChangeRef` with deps `[dirty]`; and `setTabDraft` /
  `setTabDirty` in `components/file-tab-state.ts` return the same array when the id matches
  no file tab. Gate on `tab.filePath` alone, or answer an unknown tab id with `prev.map`,
  and a restored terminal tab mounts a viewer for a directory: the report renders the shell,
  the render re-fires the report — "Maximum update depth exceeded" per frame. Pinned by
  `components/AppShell.panel-body-kinds.test.mjs`, `components/file-tab-state.test.mjs`,
  `e2e/panel-terminal-tab-loop.mjs`. ([editors-and-search](docs/agents/editors-and-search.md))
- Restoring a document's stored view state makes Monaco cancel its own word-highlight
  delayer, on the promise that contribution's cursor listener created and discarded, so
  the `CancellationError` has no owner and the page reports
  `unhandledRejection: Canceled: Canceled` at `editor.restoreViewState`. The app's rule is
  `lib/cancellation-gate.ts`: on the cancellation's own shape (`name` and `message` both
  `Canceled`) call `preventDefault()` **and** `stopImmediatePropagation()` — the dev
  overlay forwards every rejection its listener is handed, so marking it handled alone
  leaves the terminal line in place. Installed in the document head (a classic script
  precedes the overlay's deferred-module listener; a module-side gate can only silence the
  browser) and from the editor's Monaco load, on one shared install flag. Never widen it —
  a gate that swallows more hides real failures; where the promise is the app's, handle it
  there (`lib/fetch-timeout.ts`). Pinned by `lib/cancellation-gate.test.mjs` and
  `e2e/editor-view-state-cancel.mjs`. ([editors-and-search](docs/agents/editors-and-search.md))
- Layout: the center column contains topbar and chat; the right-panel block is a full-height sibling inside the outer row; no `paddingLeft: sidebarResizer.width` on the topbar. Pinned by `AppShell.right-panel-row.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- The composer is **two cards with two drafts**. `ChatWindow` builds one `composerProps` object and renders it twice: the conversation's card in the dock (`.chat-composer-dock`, the session's draft key, `placement="dock"`, `onSend={handleSend}`), and the composer a prompt's row opens with "Edit from here" portal-rendered into that row's `.message-edit-composer` box (`historyEditDraftKey(session.id)` from `lib/draft-store.ts`, `placement="inline"`, `autoFocus`, `onSend={(text, images) => handleSend(text, images, "edit")}`). The dock's card is never part of an edit: it keeps its draft, and a draft in it is no reason to refuse an edit (`handleEditContent` only marks the entry editing). Only a send from the row branches — `handleSend`'s `source` is `"dock"` by default and `const editTarget = source === "edit" ? editEntryId : null` — so a send from the bottom box while a row edits adds a message and never moves the leaf; a rejected send returns to the box it came from (`restoreSubmission` routes the edit key to `editChatInputRef`), and Cancel clears the row's draft so the next edit starts from the prompt. The row's card prefills itself with `editComposerRef.current?.replaceMessage(editingMessage)` (text, images, files; a reload mid-rewrite keeps the reader's words because a restore into a box that holds text refuses), and passes the conversation-level surfaces as `null`/`undefined` — the outbox tray, steer/follow-up, the side chat, the project and branch chips, the running-task discs, the session's banners — so a notice is never shown twice and a queued item never restores into the box the reader is not composing in. Never move the dock's card into the row (the bottom composer disappears, the reader's draft becomes the rewrite's, and `chatInputRef` — the sidebar's "Insert into chat", a quote, a restored submission, a `#` mention — points at a box that is not on screen), and never prefill the dock's composer for an edit (the clicked prompt's box never becomes the place the reader edits). The row publishes its box through `MessageView`'s `onEditSlot`, which the memo comparator must compare; losing the box (Cancel, send, a session switch, a row evicted from the rendered window) removes the row's card and leaves the dock's untouched. A full composer can live in the scrolling list only because the composer's menus cap themselves to the ancestors that clip (`getVisibleTopBoundary` / `getUpwardMenuMaxHeight` in `lib/composer-panel-placement.ts`); a portal for those menus, or a `position: fixed` one, is the regression that cuts their rows off. Pinned by `components/ChatWindow.edit-composer.test.mjs` and `e2e/edit-composer-row.mjs` (desktop and phone). ([fork-ui](docs/agents/fork-ui.md))
- The composer's card row carries **only** the `+`, the prompt and Send, on every tier. The model, the reasoning level, the tool preset, the session's switches, the side chat, Send Later and a running compaction's Stop are rows of the `+`'s menu (`components/ComposerPlusMenu.tsx`, which hosts the menus' own rows and never redraws them); while a compaction runs the `+` keeps its ink, wears the hover plate and breathes red (`composer-plus-breathe`). Send Later's armed moment rides **above** the card as a pill, and neither the pill nor the card takes a dashed edge (`[data-send-later]` is state only; the pill and the row's round actions are solid `--bg-selected` plates — the clear × in the danger tint — and only the waiting bubble wears `--send-later-edge`; the scheduled prompt's own pill opens the time field that moves its task) — never a control in the row, and never a second send button: the same Send schedules. Never put a control back in the row and never add a second control surface — the row ran out of width at a narrow window that way, and the phone's row lost its controls under the keyboard the same way. ([fork-ui](docs/agents/fork-ui.md))
- The composer's band — `.chat-composer-overlay`, the live "Edited files" row (`.chat-live-files`) and `.chat-input-shell` — is `pointer-events: none`, and its children and centred cards take the pointer back.The band is the chat column's full width with the cards centred in it, so the empty margins at each side are the conversation's surface: a wheel there must scroll the chat, not meet a band that cannot scroll. Never put `pointer-events` back on those boxes; `e2e/composer-wheel-passthrough.mjs` measures a wheel at each margin and the composer's own controls. ([fork-ui](docs/agents/fork-ui.md))
- **A composer band change moves the transcript by nothing, and the tail keeps room to scroll clear of the band.** The end-of-list spacer is the band's live height **plus** `CHAT_COMPOSER_SPACER_CLEARANCE_PX` (40px), painted on the damped curve of `lib/chat-composer-follow.ts`, and the frame loop writes two styles and no `scrollTop`: the band grows upward **over** the transcript, so expanding Task Progress, the "Edited files" card, Send Later, the steer/queue trays, an image strip, an attachment, the "Pasted text.txt" row or the composer leaves every pixel the reader is reading in place. `container.scrollTop += step.delta` is the forbidden shape — at the tail it is `scrollTop = scrollHeight`, so the text slid up on the gesture and back down on its reversal ("don't make the conversation content move up/down") and landed short when a frame dropped, which buried the tail under the band ("the bottom of the conversation content would be blocked by the chat composer and task progress … I should be still able to scroll down a little bit"). The clearance is what makes the bottom-most position readable — the band paints 32px of fade above its box, and `.chat-scroll-container`'s 34px padding clears one line, not a card. A **shrink** shortens the document, so it is held in `deferredShrink` while `shrinkIsSafe` says the viewport cannot take it (the browser's clamp is the content moving) and is released only by the reader's own scroll. The mount's `scrollTop = scrollHeight` is the only scrollport write. Pinned by `components/ChatWindow.composer-follow.test.mjs` and `lib/chat-composer-follow.test.mjs`; file: the composer spacer effect in `components/ChatWindow.tsx`. ([fork-ui](docs/agents/fork-ui.md))
- A finger's **press** on the composer's textarea writes no selection. The one press is a tap *and* the first move of a drag: `setSelectionRange` on the way down parked the caret at the end of the draft before the drag had a first move, and the phone lost drag-select ("every time i drag, the cursor would go to the end of the text"). iOS also cancels its keyboard for a `focus()` + `setSelectionRange` inside a gesture that *moves* focus. So the field is left to the browser on `pointerdown`, and the caret is repainted on the release of that pointer (`repaintComposerCaret` — the selection set to itself, which is what makes WebKit paint it — at the browser's own placement). A tap on the card's padding is armed with `armComposerCaret`, where the focus genuinely moves and there is no text under the finger. Same family as the terminal's rule: one gesture cannot blur-then-focus. ([client-platform](docs/agents/client-platform.md))
- The selected-text strip is dismissed by gestures, and **the page's selection is cleared by exactly one of them**: the release of a pointer that went down outside the strip and never moved. iOS Safari cancels the pointer the moment its own selection gesture takes over, and auto-scrolls near the text's edges, so `pointercancel` and `scroll` land *mid-drag* — clearing the selection from either wiped the range the reader was dragging, which is the report "I couldn't drag to select"; not clearing on an outside tap is the other half, because iOS keeps a long-press selection alive under a tap, so the strip's capture re-read that same selection on the tap's own `pointerup` and reopened inside the gesture that closed it ("click other place, it won't disappear"). The rules are a DOM-free reducer (`lib/selection-toolbar.ts`, pinned as event sequences by `lib/selection-toolbar.test.mjs`), the DOM is `hooks/useSelectionToolbar.ts`, and `e2e/selection-toolbar.mjs` asserts in Chromium what each gesture leaves the selection as. "Quote" never clears (upstream #1319's caret rule), and the small composer's open state is a **ref**, because its own click clears the selection before the state lands — a state-only guard closes the strip the instant it opens. ([client-platform](docs/agents/client-platform.md))
- A composer menu gets an explicit width from `lib/composer-panel-placement.ts` and is placed inside the conversation column. Never let one be shrink-to-fit on its 32px anchor (it collapses to its `minWidth` and cuts its own rows), and never clamp it to the window: 16px from the window's left edge is inside the sidebar, whose column clips the menu and paints above it (`.app-main-column` is `overflow: hidden`, the sidebar's z-index is 200, the menus' is 100). Pinned by `lib/composer-panel-placement.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- An upward composer menu is capped to the space above its anchor by `getUpwardMenuMaxHeight`, and that boundary is the chat column's clipping top and the app topbar's bottom (`getVisibleTopBoundary` / `getTopbarBoundary`, #63 — one implementation, in `lib/composer-panel-placement.ts`). A menu capped only by its own `min(60vh, 420px)` grows up behind the header, which is drawn above the chat column and covers its leading rows; on a phone `60vh` is the layout viewport while the composer sits in the visual one, so the cap is taller than the space. Pinned by `e2e/project-chip-menu.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- `SettingsPanel` keeps the `onBusyChange` guard so a desktop update cannot be dismissed mid-install. ([fork-ui](docs/agents/fork-ui.md))
- Chats own a server-created folder under the chat root (a new chat is requested with the root, never a path built in the browser); `workspaceKind` / `chatFolder` come from the server, and chats stay out of project trust / worktrees / project files / terminals / the right panel. Server policy keeps a chat off the shell, with file tools confined to its folder, `read` also opening skills and files the user named in their own message (read-only), MCP tools limited to those their server marks read-only, no extension tool the user has not allowed, and context-file-free, even for persisted sessions. Only the per-chat unlock (`pi-web:chat-unlock`, never on a network-exposed server) lifts that. Legacy chats (the old shared `chat-workspace` cwd) keep their old policy. A locked chat that withholds an installed extension's tool says so in the app's words and offers its own switch — the prompt is told the tool exists, and `chat-access` answers `unavailableTools` so the composer card can name it; a silent refusal that leaves the model explaining tool schemas to the user is the regression this pins. ([fork-chat-workspace](docs/agents/fork-chat-workspace.md))
- The worker's `?v=` picks its build (`components/PwaRegistration.tsx`, `OFFLINE_MODE` in `public/sw.js`): production is the offline build, development registers the same script as `?v=dev` for **push only** — it precaches nothing, answers no request, and deletes every `pi-web-*` cache on activate. A dev page on the offline build pins the previous build's chunks; a phone with no registration at all cannot turn "Notify this device" on. ([client-platform](docs/agents/client-platform.md))
- A production navigation is answered by the server, never by a cached document. A refused connection is `offline.html` at once; a server that accepts and stays silent is `unavailable.html` after `NAVIGATION_TIMEOUT_MS` (15 s) — the two cases are different news, and a page that says "offline" must be true. Both pages carry `public/offline-recovery.js` (probe `/api/home`, self-reload, the `localStorage` reload budget); production entries pass `--keepAliveTimeout 65000` (`bin/keep-alive.js`) because Next's 5 s default is shorter than a browser's socket reuse. A stream every tab wants goes through `openSharedEventStream[Handle]()` with a `pi-web:*` name (one leader per browser; the file watchers fan into `?type=watch-all`); a stream whose handlers must run per tab (an open session, a terminal panel) opens its own and says so. ([client-platform](docs/agents/client-platform.md))

---

### Two kinds of branching — don't confuse them
- **Fork** (Fork button on user message): creates a new independent `.jsonl` file (`parentSession` header field). In the sidebar it is a row of its own beside its source, marked with the fork glyph; only subagent runs, side chats and the supervisor's evaluator nest under a row, folded by default (`lib/sidebar-session-nodes.ts`, `lib/sidebar-subagent-expansion.ts`, #237).
- **In-session branch** (Continue button / BranchNavigator): calls `navigate_tree` within the same file. Multiple entries share the same `parentId`. Switching between them calls `/api/sessions/[id]/context?leafId=`.

### Upstream merge sentinels (not the same "fork" as session fork)
This repo is a fork of `agegr/pi-web` and periodically merges upstream. `components/fork-extractions.test.mjs` guards the failure mode that a clean merge can still be wrong: code this fork *moved* to another file reappears at its origin, or a fork change is silently reverted. Git does not track cross-file moves, so neither shows up in `tsc`, eslint, or the upstream suite.

When one of those assertions fails, the default is to restore the behaviour, not to delete the assertion. A failure saying a marker is "absent from the origin but also from the extraction targets — it looks deleted, not moved" means the feature is probably gone: that is exactly how the project-picker filter box was found missing after a restyle had left every project past the 7-row cap unreachable. Risk levels live in `scripts/fork-ownership.json`; the reasoning is in `docs/ownership-boundaries.md`.

The third direction is `forbiddenMarkers` on a `FORK_FEATURES` entry: a region the *fork* deleted that upstream still ships. A clean merge re-adds it silently, so the entry asserts those strings stay absent from the file (currently the new-session branding header in `components/ChatWindow.tsx`). A failure there means "put the removal back", never "drop the marker".

### Upstream integration and selective backport policy

This repository is a maintained fork, not a mirror. Do not routinely merge, rebase, or synchronize the upstream default branch. Bring upstream work in only when the user selects a PR/commit or explicitly asks for an intake review. Prefer a small, deliberate cherry-pick/backport over a broad merge.

For each selected PR or commit, inspect the complete diff, linked issues, dependency commits, SDK/API assumptions, and affected fork-owned files. Determine whether it is self-contained; include only required dependencies. Decline unrelated changes and upstream UI/features the fork has intentionally rejected. Before applying, record the source PR/commit and intended scope; after applying, run fork-specific tests and inspect the final diff for reverted fork behavior. Do not treat a green upstream CI run as proof that the fork integration is correct. Full historical reasoning (segments E, F, G, including adopted and declined work) is in [merge-history.md](docs/merge-history.md).

The rules that still bind any selected backport or explicitly requested merge:
- **Upstream owns SDK adaptation.** Exact system prompts go through `lib/exact-system-prompt.ts` (`before_agent_start`); the session list comes from `lib/session-list-scanner.ts`; MCP and Code mode run on ADR 0006's `builtin:*` extensions (`createMcpExtension()` is never passed as a bare inline factory) and `resolveActiveToolNames()` replaced `withExtensionTools()`. Do not re-add a second path for any of these.
- **Declined upstream UI stays declined**: the sidebar explorer and resizable session/explorer panes (`data-resize-handle="sidebar-sections"`), `DirectoryPicker`, `ChatMinimap`, `getSessionListIndices` windowing, the second mobile toolbar group, the topbar models/skills/settings quick-buttons, `ExtensionStatusBar` (the fork's `ExtensionStatusLine` replaces it). A backport that brings one back is re-introducing declined UI, not a test to satisfy. `SessionSearch` is the opposite case: upstream shipped it and the fork's sidebar **mounts it** for the search box's prompt/full-text results (`open={contentSearch}`, `lib/session-search.ts`), so a backport that drops the import silently leaves a search box that searches only titles — restore the mount, and `components/SessionSidebar.session-search.test.mjs` is what says so.
- **Fork layers that must survive integration**: `userHome()` routing instead of literal `homedir()`, models-config literal-key redaction, `resolveSessionReferences` in the send/queue paths, the monotonic request-id guards in `useAgentSession`, the project-tree sidebar with the full-height layout, desktop i18n and Settings sections.
- **`lib/startup-preferences.ts` stays deleted** (new-session model picks are session-scoped); `PUT /api/models/default` is the only writer of global defaults.
- **`package-lock.json` keeps the tauri plugin versions pinned to `src-tauri/Cargo.lock`**: restore HEAD's lock before `npm install --package-lock-only`, or the carets re-resolve and `release-workflows.test.mjs` fails.
- After an explicitly requested merge: `node scripts/upstream-css-baseline.mjs update <upstream-ref>` and `npm run drift`. Selective backports should update only the relevant baseline/ownership records; do not run a blanket upstream sync as a side effect.

## Pi Session File Format

Location: `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`

```jsonl
{"type":"session","version":3,"id":"<uuid>","timestamp":"...","cwd":"/path","parentSession":"/abs/path/to/parent.jsonl"}
{"type":"model_change","id":"<8hex>","parentId":null,"provider":"zenmux","modelId":"claude-sonnet-4-6","timestamp":"..."}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"user","content":"..."}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"assistant","content":[...],...}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"toolResult","toolCallId":"...","content":[...]}}
{"type":"compaction","id":"<8hex>","parentId":"<8hex>","summary":"...","firstKeptEntryId":"<8hex>","tokensBefore":N}
{"type":"session_info","id":"...","parentId":"...","name":"user-defined name"}
```

`SessionContext.entryIds[]` parallels `messages[]`: each displayed message's `.jsonl` entry id, used for fork and navigate_tree.

## Styling: fork CSS lives only in `app/native-theme.css`

**UI consistency is mandatory (user requirement).** Every application menu, dropdown,
option picker and autocomplete popup must use the shared `.app-menu` surface and menu
tokens in `app/native-theme.css`. Form choices use `components/AppSelect.tsx`; do not
introduce raw `<select>` controls or OS-native application option menus. Preserve the
same palette, nested radii, inset, row spacing, selected/disabled states and focus
treatment in both themes. Use the existing design as the reference, consult the
sources in `docs/ui-menu-audit.md`, and inspect actual rendered states at desktop and
narrow widths before claiming visual consistency. System file/directory dialogs are
separate OS tasks. Run `node --test scripts/ui-menu-consistency.test.mjs` after menu work;
changes to shared choices also run `node e2e/option-controls.mjs`.

`app/globals.css` and `app/settings.css` are pi-web's and stay byte-identical to upstream — `scripts/upstream-css-baseline.test.mjs` fails on any edit. Put every fork rule in `app/native-theme.css` (imported last in `app/layout.tsx`); overrides of upstream rules that other theme rules must beat go in its "fork base layer" at the top. After an upstream merge run `node scripts/upstream-css-baseline.mjs update <upstream-ref>` (the sync workflow does). Layout of the theme file and the design intent to restore after a merge: `docs/native-theme.md`.

### Reusable classes, not inline styles (user requirement)

- Style through the semantic, reusable classes of `app/native-theme.css`
  (and the upstream sheets where they already exist). Before writing a
  style, read the existing sheets, tokens and component classes; reuse
  what is there.
- No inline `style`, no generated inline style, no styling values written
  in TSX, except where the value must be computed at runtime (a measured
  box, a drag size, a `--var` the layout needs). Even then keep the
  static part in a class and pass only the measured number inline.
- A new style goes in the right sheet under a semantic class name — never
  in a component, never as a one-off rule attached to an element type.
- Do not duplicate declarations and do not add a second class that does
  what an existing one does; extend the existing selector.
- Keep structure in the component and appearance in CSS. Do not add
  hardcoded colors, spacing, radii, shadows, or font sizes when a token
  from **CSS Variables** below (or a shared `.app-menu` / `SettingsUi`
  block) already expresses the value.

## CSS Variables (`app/globals.css`, re-tokened in `app/native-theme.css`)

```
--bg --bg-panel --bg-hover --bg-selected --border
--text --text-muted --text-dim
--accent --user-bg --tool-bg
--font-mono
```

## Borderless Surface-Based UI Design

For all new features and UI components, prefer a borderless, surface-based visual design.

**Core principle:** Use subtle background-color differences, tonal hierarchy, spacing, and component shapes to distinguish UI elements instead of relying on visible borders or outlines.

1. **Prefer background contrast over borders.** Panels, cards, buttons, input fields, dropdowns, popovers, and other components should use appropriately differentiated surface colors.
2. **Minimize decorative borders.** Do not add borders simply to make components visually distinct. Use spacing, background contrast, and radius instead.
3. **Use consistent interactive states.** Hover, active, selected, disabled, and focused states must be visually distinguishable through appropriate background changes, opacity, accent colors, or accessible focus indicators.
4. **Use semantic design tokens.** Reuse the existing theme system and CSS variables. Do not introduce arbitrary hardcoded colors or duplicate design tokens.
5. **Keep shadows subtle.** Reserve shadows primarily for elevated elements such as dialogs, popovers, dropdowns, and floating panels.
6. **Use consistent corner radii.** Follow the existing radius scale and maintain consistency across similar component types.
7. **Prefer whitespace over dividers.** Use separators only when they meaningfully improve information hierarchy or readability.
8. **Preserve functional borders when necessary.** Borders or outlines remain acceptable for accessibility, keyboard focus, validation errors, meaningful component boundaries, and other functional requirements.
9. **Support both dark and light themes.** Surface hierarchy must remain visually coherent in both themes.
10. **Maintain visual consistency.** Before implementing a new component, inspect existing components and reuse established visual patterns rather than introducing a different design language.

These are default design principles, not absolute restrictions. Prioritize usability, accessibility, visual consistency, and the purpose of each component.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->



<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
