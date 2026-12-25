import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { parseSentinelDecision } = await jiti.import("./sentinel-decision.ts");
test("strict approve and deny parse", () => {
  assert.deepEqual(parseSentinelDecision('{"decision":"approve","reason":"needed"}'), { kind: "decision", decision: { decision: "approve", reason: "needed" } });
  assert.equal(parseSentinelDecision('```json\n{"decision":"deny","reason":"unrelated"}\n```').kind, "decision");
});
test("prose, malformed, extra fields, unknown values fail", () => {
  for (const bad of ["looks fine", "not json", '{"decision":"maybe","reason":"x"}', '{"decision":"approve"}', '{"decision":"approve","reason":"x","extra":1}', '{"decision":"approve","reason":""}']) {
    assert.equal(parseSentinelDecision(bad).kind, "invalid", bad);
  }
});
