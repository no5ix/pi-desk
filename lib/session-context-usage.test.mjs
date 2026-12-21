import assert from "node:assert/strict";
import test from "node:test";

// A completed conversation answers no live `get_state`, so the header's context chip used to
// show nothing on it. The reading is rebuilt here from the session file, on pi's own rules:
// the last trustworthy assistant usage plus an estimate of what was appended after it, the
// post-compaction trust gate, and the window from models.json or pi's built-in catalog.

const jiti = (await import("jiti")).createJiti(import.meta.url, { tsconfigPaths: true });
const {
  estimateContextMessagesTokens,
  estimateSessionContextUsage,
  readSessionContextUsage,
  resolveContextWindow,
  sessionModelFromEntries,
} = await jiti.import("./session-context-usage.ts");

const ts = "2026-01-01T00:00:00.000Z";
const usage = (input, output, cacheRead = 0, cacheWrite = 0) => ({
  input, output, cacheRead, cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
const entry = (id, parentId, payload) => ({ id, parentId, timestamp: ts, ...payload });
const user = (id, parentId, text = "a prompt of some length") =>
  entry(id, parentId, { type: "message", message: { role: "user", content: text, timestamp: 1 } });
const assistant = (id, parentId, u, { stopReason = "endTurn", provider = "acme", model = "model-x" } = {}) =>
  entry(id, parentId, {
    type: "message",
    message: { role: "assistant", content: [], provider, model, stopReason, usage: u, timestamp: 1 },
  });
const compaction = (id, parentId, firstKeptEntryId) =>
  entry(id, parentId, { type: "compaction", summary: "a summary", firstKeptEntryId, tokensBefore: 90_000 });

test("the last trustworthy usage is the measurement, plus what was appended after it", () => {
  const entries = [
    user("u1", null),
    assistant("a1", "u1", usage(1_000, 50, 200)),
    user("u2", "a1", "a short follow-up"),
  ];
  const reading = estimateSessionContextUsage(entries, 100_000, null);
  assert.ok(reading, "a window and a usage give a reading");
  assert.ok(reading.tokens > 1_250, `the measured turn plus the follow-up (${reading.tokens})`);
  assert.ok(reading.tokens < 1_250 + 200, `the follow-up is estimated from its size, not invented (${reading.tokens})`);
  assert.equal(reading.percent, (reading.tokens / 100_000) * 100);

  // No usage at all: everything is estimated, and it is still a size.
  const noUsage = [user("u1", null), user("u2", "u1")];
  assert.ok(estimateContextMessagesTokens([{ role: "user", content: "text", timestamp: 1 }]) > 0);
  assert.equal(estimateSessionContextUsage(noUsage, 0, null), null, "no window: no percentage to show");
});

test("an aborted or errored turn is not trusted, and the scan falls back to the last turn that answered", () => {
  const entries = [
    user("u1", null),
    assistant("a1", "u1", usage(80_000, 10)),
    user("u2", "a1"),
    assistant("a2", "u2", usage(1_000, 5), { stopReason: "aborted" }),
  ];
  const reading = estimateSessionContextUsage(entries, 100_000, null);
  // pi's rule: the aborted turn's usage measures nothing, so the size is the last turn that
  // answered plus an estimate of everything appended after it.
  assert.ok(reading.tokens >= 80_010 && reading.tokens < 81_000,
    `the measured turn stands, the aborted turn adds an estimate (${reading.tokens})`);

  const errored = [user("u1", null), assistant("a1", "u1", usage(50_000, 5), { stopReason: "error" })];
  const estimated = estimateSessionContextUsage(errored, 100_000, null);
  assert.ok(estimated.tokens < 1_000, `nothing is trustworthy, so the content is estimated (${estimated.tokens})`);
});

test("after a compaction only a post-compaction answer can be trusted", () => {
  const preOnly = [
    user("u1", null),
    assistant("a1", "u1", usage(90_000, 1_000)),
    compaction("c1", "a1", "u1"),
  ];
  const unknown = estimateSessionContextUsage(preOnly, 128_000, null);
  assert.deepEqual(unknown, { tokens: null, contextWindow: 128_000, percent: null },
    "the window is known, the size is not, until the next response");

  const answered = [...preOnly, user("u2", "c1"), assistant("a2", "u2", usage(4_000, 20))];
  const known = estimateSessionContextUsage(answered, 128_000, null);
  assert.ok(known.tokens >= 4_020, `the post-compaction turn is the measurement (${known.tokens})`);
  assert.ok(known.percent > 0);
});

test("the model the conversation answers on", () => {
  assert.deepEqual(
    sessionModelFromEntries([
      user("u1", null),
      entry("m1", "u1", { type: "model_change", provider: "acme", modelId: "first" }),
      entry("m2", "m1", { type: "model_change", provider: "acme", modelId: "second" }),
    ]),
    { provider: "acme", modelId: "second" },
    "the last recorded model wins",
  );
  assert.deepEqual(
    sessionModelFromEntries([user("u1", null), assistant("a1", "u1", usage(10, 1), { provider: "vendor", model: "answerer" })]),
    { provider: "vendor", modelId: "answerer" },
    "a session that never wrote a model_change answers from its last reply",
  );
  assert.equal(sessionModelFromEntries([user("u1", null)]), null);
});

test("the window comes from what the user states, then from pi's catalog", async () => {
  const config = {
    providers: {
      custom: {
        models: [{ id: "m", contextWindow: 256_000 }, { id: "n", contextWindow: 32_000 }],
        modelOverrides: { m: { contextWindow: 512_000 } },
      },
    },
  };
  assert.equal(resolveContextWindow("custom", "m", config), 512_000, "the app's override is the user's number");
  assert.equal(resolveContextWindow("custom", "n", config), 32_000, "a model entry with no override states its own");
  assert.equal(resolveContextWindow("custom", "missing", config), 0, "nothing stated: no percentage");
  assert.equal(resolveContextWindow("", "m", config), 0);

  // pi's built-in catalog, through pi's own provider list, so the ids cannot drift here.
  const { getBuiltinModels, getBuiltinProviders } = await import("@earendil-works/pi-ai/providers/all");
  const probe = getBuiltinProviders()
    .map((provider) => ({ provider, model: getBuiltinModels(provider).find((m) => (m.contextWindow ?? 0) > 0) }))
    .find((found) => found.model);
  assert.ok(probe?.model, "the built-in catalog carries context windows");
  assert.equal(resolveContextWindow(probe.provider, probe.model.id, { providers: {} }), probe.model.contextWindow,
    "a built-in model answers with pi's own window");
  assert.equal(resolveContextWindow(probe.provider, "not-a-model-here", { providers: {} }), 0);
});

test("a session read never fails over a context reading", () => {
  assert.equal(readSessionContextUsage([], null, { providers: {} }), null);
  assert.equal(readSessionContextUsage([{ id: "x", parentId: null, timestamp: ts, type: "nonsense" }], "nope", { providers: {} }), null);
  const completed = [
    user("u1", null),
    entry("m1", "u1", { type: "model_change", provider: "custom", modelId: "m" }),
    assistant("a1", "m1", usage(120_000, 800), { provider: "custom", model: "m" }),
  ];
  const reading = readSessionContextUsage(completed, null, { providers: { custom: { models: [{ id: "m", contextWindow: 200_000 }] } } });
  assert.ok(reading && reading.tokens >= 120_800, `the file's numbers give a completed session a real reading (${reading?.tokens})`);
  assert.ok(reading.percent > 60 && reading.percent < 61);
});

// The wiring, so a completed conversation cannot lose its context info again: the session read
// answers with the reading, the hook consumes it, and the header renders it. The runtime's
// projection carries it too - a conversation the runtime *does* hold is served by `session.view`,
// not the disk branch, and that projection carried stats and the plan while the chip's percentage
// went missing (the header showed only cumulative totals on a session opened from the sidebar).

test("the session read answers with the reading, and the header consumes it", async () => {
  const { readFile } = await import("node:fs/promises");
  const route = await readFile(new URL("../app/api/sessions/[id]/route.ts", import.meta.url), "utf8");
  const hook = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
  const shell = await readFile(new URL("../components/AppShell.tsx", import.meta.url), "utf8");
  const view = await readFile(new URL("./session-view.ts", import.meta.url), "utf8");
  const host = await readFile(new URL("../runtime/host.ts", import.meta.url), "utf8");

  assert.match(route, /import \{ readSessionContextUsage \} from "@\/lib\/session-context-usage";/);
  assert.match(route, /contextUsage = readSessionContextUsage\(sm\.getBranch\(\) as SessionEntry\[\], leafId\);/,
    "the disk read - the conversation the runtime does not hold - computes the reading from the branch");
  assert.match(route, /contextUsage = view\.contextUsage \?\? null;/,
    "the live branch takes the reading from the runtime's projection - `get_state` stays authoritative because it follows the load");
  assert.match(view, /readSessionContextUsage\(manager\.getBranch\(\) as SessionEntry\[\], leafId\)/,
    "the runtime's detail projection computes the reading over the branch it holds");
  assert.match(host, /getBranch\(\): unknown\[\];/,
    "the host hands the projection the manager's branch");
  assert.equal(route.match(/\.\.\.\(contextUsage \? \{ contextUsage \} : \{\}\),/g)?.length, 2,
    "both bodies of the response carry it beside `stats`, so a perf-attached read is not the only one that answers");

  assert.match(hook, /contextUsage\?: ContextUsage \| null;/, "the client's SessionData declares the field");
  assert.match(hook, /if \(d\.contextUsage\) setContextUsage\(d\.contextUsage\);/,
    "the read seeds the ring; a live `get_state` read stays authoritative because it follows");

  assert.match(shell, /const headerContextUsage = contextUsage \?\? sessionStats\?\.contextUsage \?\? null;/,
    "the chip reads the live reading, the file-derived one behind it, the totals behind that");
  assert.match(shell, /<TopbarContextChip\n\s*contextUsage=\{headerContextUsage\}\n\s*sessionStats=\{sessionStats\}\n\s*\/>/);
});
