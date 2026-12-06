// The web process subscribes to the runtime's **whole** event feed and pushes every frame of
// every session into that session's mirror - with no browser attached. The mirror kept 400
// events, and 400 is a *count*: an assistant `message_end`, a tool result, a
// `tool_execution_update` carrying a chunk of output. A run that streams a 2 MB tool result
// parks that payload in the mirror of a session nobody is watching, per session, for the life
// of the process. The report the app had for this store was `sessions.live (runtime)` - the
// *runtime's* RSS - so the web process's own memory report read ~0 for the largest thing it
// keeps, and no pruner was registered, so the valve could not take it back.
//
// This pins the four things that closed it: a byte bound next to the count bound, release on
// a destroyed session with no stream attached, a pruner, and a bucket of the web process's own.

import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const source = await import("node:fs/promises").then((fs) => fs.readFile("lib/runtime-client.ts", "utf8"));
// Loaded first: the pruner is registered by this module's own load, so a test that asks the
// registry before importing it is a test of ordering, not of the pruner.
const client = await jiti.import("./runtime-client.ts");

test("the mirror buffer is bounded in bytes as well as in count", () => {
  assert.match(source, /export const SESSION_BUFFER_MAX_BYTES\s*=\s*\d+/, "the byte bound is a named constant");
  assert.match(
    source,
    /while \(mirror\.buffer\.length > SESSION_BUFFER_LIMIT \|\| mirror\.bufferBytes > SESSION_BUFFER_MAX_BYTES\)/,
    "the trim loop answers to both bounds (a count-only cap is what let a long run accumulate)",
  );
  assert.match(source, /mirror\.bufferBytes \+= estimateEntryBytes\(event\)/, "charged as each event arrives");
  assert.match(source, /mirror\.bufferBytes -= estimateEntryBytes\(dropped\.event\)/,
    "and given back on the drop, so the running figure cannot drift upward");
  assert.match(source, /mirror\.bufferDropped \+= 1;/,
    "every drop is counted, so a reopen takes the gap path instead of a timeline with a hole");
});

test("a destroyed session with no stream attached gives its events back, and keeps the shell", () => {
  assert.match(
    source,
    /if \(mirror\.streamCount === 0\) releaseMirrorEvents\(mirror, "destroyed"\);/,
    "the events and the streamed-message copy are released when the session dies and no page is reading it",
  );
  assert.doesNotMatch(source, /current\.sessions\.delete\(frame\.sessionId\)/,
    "the shell is not deleted: `ensureMirror`'s gap contract needs a mirror that reports a drop");
  const body = source.slice(source.indexOf("function releaseMirrorEvents"), source.indexOf("export function runtimeMirrorBytes"));
  assert.match(body, /mirror\.bufferDropped \+= mirror\.buffer\.length;/, "clearing a buffer leaves the hole marker");
  assert.match(body, /mirror\.streamingMessage = undefined;\s*\n\s*mirror\.streamingBytes = 0;/,
    "and the last streamed-message copy goes with it");
});

test("the store is prunable, and the pruner never touches a live stream", async () => {
  const { listCachePruners } = await jiti.import("./cache-registry.ts");
  const pruner = listCachePruners().find((entry) => entry.name === "runtime session mirrors");
  assert.ok(pruner, "registered (the store had no pruner at all, so the valve could not release it)");
  assert.equal(pruner.priority, 2, "derived: the runtime re-sends what a page needs on the next subscribe");
  assert.equal(typeof pruner.bytes, "function");
  assert.equal(typeof pruner.prune, "function");

  const source2 = source.slice(source.indexOf("export function pruneRuntimeMirrors"), source.indexOf("registerCachePruner({"));
  assert.match(source2, /mirror\.streamCount === 0 && !mirror\.running/,
    "a mirror with a live stream, and a running session, are never candidates");
  assert.match(source2, /\.sort\(\(a, b\) => a\.lastEventAt - b\.lastEventAt\)/, "released oldest-event first");
});

test("the meter names the web process's own mirror bytes", async () => {
  assert.equal(typeof client.runtimeMirrorBytes(), "number", "byte figure, no walk (charged once, added here)");
  assert.equal(typeof client.runtimeMirrorCount(), "number");
  assert.ok(client.runtimeMirrorReleasableBytes() <= client.runtimeMirrorBytes(),
    "the releasable figure is a subset of the total");
  assert.equal(typeof client.pruneRuntimeMirrors(0), "number", "the pruner answers with a byte count");

  const serverMemory = await import("node:fs/promises").then((fs) => fs.readFile("lib/server-memory.ts", "utf8"));
  assert.match(serverMemory, /name: "sessions\.mirrors \(web\)"/,
    "a bucket of its own, not folded into `sessions.live (runtime)`, which is the runtime's RSS");
  assert.match(serverMemory, /runtimeMirrorBucket\(\),/, "and it is in the list the report prints");
});

test("a settled run with no stream attached drops its streamed-message copy", () => {
  assert.match(
    source,
    /if \(event\.type === "agent_settled" && mirror\.streamCount === 0\) \{\n\s*mirror\.streamingMessage = undefined;\n\s*mirror\.streamingBytes = 0;\n\s*\}/,
    "the copy belongs to the page that is reading it; the next subscribe re-seeds it from the runtime",
  );
  assert.match(source, /mirror\.buffer = \[\];\n\s*mirror\.bufferBytes = 0;/,
    "and a subscribe that clears the buffer clears the accounting with it");
});
