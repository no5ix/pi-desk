# Provider request capture

Provider-request capture is opt-in because it records prompts, conversation history, and tool definitions.

Set these environment variables in the Pi Desk runtime before the requests you want to inspect:

```sh
PI_DESK_CAPTURE_PROVIDER_REQUESTS=1
PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR=/tmp/pi-desk-provider-captures
```

If `PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR` is omitted, captures are written under:

```text
<pi-agent-dir>/pi-desk/provider-request-captures/
```

Each session gets one JSONL file whose filename is a SHA-256 hash of its session ID. The record itself contains the session ID and role (`branch`, `side-chat`, or `evaluator`), provider/model/API, runtime identity, the exact normalized transcript passed into the agent's stream function, the effective system prompt and hashes, and tool names.

The session-scoped `before_provider_request` extension hook captures the provider-specific serialized payload after earlier extension rewrites and immediately before dispatch. The SDK invokes this hook through its `onPayload` callback. Retries are recorded as separate payload attempts under the same request index. The normalized agent-input record is also retained as a fallback if a provider path does not invoke the hook.

Capture-file writing is disabled unless `PI_DESK_CAPTURE_PROVIDER_REQUESTS=1`; effective prompt snapshots are maintained separately for Side Chat and Evaluator inheritance. API keys and credential-like fields are redacted, and inline image data and image data URLs are omitted while retaining an omission marker and original string length. Capture files are created with mode `0600` in a directory created with mode `0700`; treat the prompt and message contents as sensitive nonetheless.

The test suite covers the capture boundary, payload-transform preservation, Branch/Side Chat/Evaluator prompt and runtime comparisons, tool-definition parity, and cross-project shared-prefix ordering.
