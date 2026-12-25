# Sentinel: Bash permission authorization

Sentinel is a persistent, read-only reviewer for a worker's Bash requests that need to cross the worker's per-session Seatbelt boundary. The worker never escalates itself. The preflight classifier in `lib/sandbox/sentinel-command-analysis.mjs` uses a quote-aware shell segmentation/tokenization pass adapted from Pi's classifier, then checks common write intents and paths. It is a routing mechanism, not the security boundary: ordinary commands remain under the worker's Seatbelt profile, and unsupported or dynamic syntax is routed to Sentinel.

The parser is intentionally not a complete shell grammar. Unbalanced quoting, subshells, heredocs, process substitutions, and other unsupported forms are treated as incomplete and routed to Sentinel. It recognizes common command and redirection paths, including compact redirections and relative paths embedded in quoted interpreter source. It cannot infer every program's filesystem behavior; Seatbelt remains the enforcement boundary for commands that stay sandboxed.

Sentinel (`internalRole: "sentinel"`) has only read-only inspection tools (`read`, `grep`, `find`, `ls`) and is explicitly scoped to the owning worker's sandbox executor. Its prompt receives the worker's latest user task context, exact command, working directory, static analysis, and environment variable names. It cannot execute Bash, write files, or approve its own actions. One persistent Sentinel session is kept per worker; evaluations serialize, timeouts and cancellations fail closed, and the worker enters the explicit `sentinel_wait` phase while a decision is pending. MCP wait/stall handling remains separate.

An approval is tied to the original decision request ID and signed over the decision, request ID, worker session ID, exact command, canonical cwd, shell path, environment, timeout, expiry, and one-use nonce. The trusted launcher resolves the session capability and verifies that its owner ID matches the signed session ID, validates the cwd against that session's roots, validates the shell executable, checks the signature, and consumes the nonce before launch. There is no automatic retry after a sandboxed attempt.

Approved Bash runs outside the worker's restrictive file-write profile, but a narrow Seatbelt guard denies direct execution of Git binaries. The owning session's authenticated Git shim is placed first on PATH and receives only that session's broker socket and bearer. Git therefore continues through the host-side argument policy, push preflight, and protected-ref checks instead of silently falling back to ordinary host Git. The guard profile is temporary and removed when the invocation exits.

Both the built-in Bash tool and the project Bash extension use the same Sentinel-aware relay. The runtime process and MCP servers remain unsandboxed; per-session worker isolation remains independent.

Timeout: `PI_WEB_SENTINEL_TIMEOUT_MS` (default 120 seconds).
