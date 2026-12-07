import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The console line `[browser] Failed to load tools: TypeError: Load failed` came from a load
// that had nothing left to report: the page navigated away (WebKit rejects the in-flight fetch
// with `TypeError: Load failed`), and the same sentence is what a server that is restarting
// answers with. The reader already sees that outage on the reconnect banner and the runtime
// notice; the red stack under it only made the console look like the tool list is broken.
// A load that is stale (the reader switched sessions) and a transport failure are therefore
// quiet, while a server refusal — the case the log exists for — stays loud.

const source = readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the tools load reports a failure only to someone still waiting for it", () => {
  const load = source.match(/const loadTools = useCallback\(async \(sid: string[\s\S]*?\n  \}, \[chatWorkspace, onSystemToolsChange, setToolPresetState\]\);/);
  assert.ok(load, "loadTools body found");
  assert.match(load[0], /const isCurrent = \(\) => \(\n\s*sessionIdRef\.current === sid\n\s*&& toolsLoadIdRef\.current === requestId\n\s*\);/,
    "the newest-request guard is what the report is gated on");
  assert.match(
    load[0],
    /if \(isCurrent\(\) && !isTransportFailure\(e\)\) console\.error\("Failed to load tools:", e\);/,
    "a stale load and a request that never reached a server print nothing",
  );
  assert.match(source, /import \{[^}]*\bisTransportFailure\b[^}]*\} from "@\/lib\/fetch-timeout";/,
    "the classifier is the shared one, not a message check written at the call site");
});

test("the tools load keeps applying the preset and the system tools on success", () => {
  const load = source.match(/const loadTools = useCallback\(async \(sid: string[\s\S]*?\n  \}, \[chatWorkspace, onSystemToolsChange, setToolPresetState\]\);/)[0];
  assert.match(load, /const tools = await sendAgentCommand<ToolEntry\[\]>\(sid, \{ type: "get_tools" \}\);/);
  assert.match(load, /if \(!tools \|\| !isCurrent\(\) \|\| !sessionHookMountedRef\.current\) return null;/,
    "a reply that arrived for a session the reader left applies nothing");
  assert.match(load, /onSystemToolsChange\?\.\(tools\);/);
  assert.match(load, /return tools;/);
});
