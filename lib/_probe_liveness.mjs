import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const repo = "/Users/lynx/Documents/github/pi-desk/lib";
process.env.PI_CODING_AGENT_DIR = await mkdtemp(join(tmpdir(), "probe-agent-"));
const jiti = createJiti(`file://${repo}/probe.mjs`, { tsconfigPaths: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import(join(repo, "rpc-manager.ts"));
const { RUN_LIVENESS_TICK_MS } = await jiti.import(join(repo, "agent-run-liveness.ts"));
const { createLivenessHarness } = await jiti.import(join(repo, "run-liveness-test-harness.mjs"));

const real = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, now: Date.now };
function enableMock(now) {
  const state = { now };
  const intervals = [];
  globalThis.setInterval = (fn, ms) => { const h = { fn, ms, next: state.now + ms }; intervals.push(h); return h; };
  globalThis.clearInterval = (h) => { const i = intervals.indexOf(h); if (i >= 0) intervals.splice(i, 1); };
  Date.now = () => state.now;
  return (ms) => {
    const target = state.now + ms;
    for (const h of [...intervals]) {
      if (!intervals.includes(h)) continue;
      while (h.next <= target) { state.now = h.next; h.next += h.ms; h.fn(); }
    }
    state.now = target;
  };
}
const tick = enableMock(2_000_000);

const nextTurn = () => new Promise((r) => setImmediate(r));
async function started(inner, turns = 80) {
  for (let i = 0; i < turns; i += 1) {
    if (inner.prompts.length > 0) return true;
    await new Promise((r) => setTimeout(r, 0));
  }
  return inner.prompts.length > 0;
}

const { makeInner, watch } = createLivenessHarness(AgentSessionWrapper);
const t = { after: () => {} };
const inner = makeInner({ hang: true });
const seen = watch(inner, t, { noticeMs: 60_000, abortMs: 0 });
void seen.wrapper.send({ type: "prompt", message: "hi" });
await nextTurn();
const s1 = await seen.wrapper.send({ type: "get_state" });
console.log("after 1 nextTurn: prompts=" + inner.prompts.length, "phase=" + s1.runLiveness?.phase, "stalled=" + seen.stalled().length);
const ok = await started(inner);
const s2 = await seen.wrapper.send({ type: "get_state" });
console.log("after started(): " + ok, "phase=" + s2.runLiveness?.phase, "noProgressMs=" + s2.runLiveness?.noProgressMs);
tick(RUN_LIVENESS_TICK_MS);
console.log("tick 15s: stalled=" + seen.stalled().length, "phase=" + (await seen.wrapper.send({ type: "get_state" })).runLiveness?.phase);
tick(RUN_LIVENESS_TICK_MS * 3);
console.log("tick 60s: stalled=" + seen.stalled().length);
globalThis.setInterval = real.setInterval; globalThis.clearInterval = real.clearInterval; Date.now = real.now;
await rm(process.env.PI_CODING_AGENT_DIR, { recursive: true, force: true });
process.exit(0);
