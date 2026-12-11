import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The route that turns the supervisor's Test Mode on and off.
 *
 * Two promises the page depends on. The write is **partial**: the page sends one field per control, and the
 * record must come back whole, so a switch that moves `mode` cannot silently reset the intervention the
 * reader chose. And the write touches only its own key: the thresholds above it are the reader's everyday
 * patience, and a Test Mode that rewrote them is a machine that stops supervising at the numbers its owner
 * set. `testTimeoutMs` rides on both answers because the page states the mode's effect in numbers, and the
 * number belongs to the app (`lib/supervisor-settings.ts`), not to a client-side copy.
 */

const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-web-supervisor-test-mode-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, PUT, dynamic } = await jiti.import("./route.ts");
const { DEFAULT_SUPERVISOR_TIMEOUTS } = await jiti.import("../../../../lib/supervisor-settings.ts");

const settingsPath = path.join(agentDir, "settings.json");
const JSON_HEADERS = { host: "localhost", "Content-Type": "application/json" };

function request(method, body, headers = JSON_HEADERS) {
  return new Request("http://localhost:3000/api/supervisor/test-mode", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function writeSeed(record) {
  await mkdir(agentDir, { recursive: true });
  await writeFile(settingsPath, JSON.stringify(record), "utf8");
}

test("the route is dynamic, and GET answers the whole record with the mode's own numbers", async () => {
  assert.equal(dynamic, "force-dynamic", "the page reads the mode as it is on disk, never a cached build");
  const response = await GET();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, { mode: "off", intervention: "stop", overrideRefusals: false, testTimeoutMs: 5000 },
    "a machine that never heard of Test Mode answers Off, with the five-second number it would use");
});

test("a partial PUT merges over what is saved, so one control cannot reset another", async () => {
  await writeSeed({ supervisorTestMode: { mode: "off", intervention: "steer", overrideRefusals: true } });
  const response = await PUT(request("PUT", { mode: "standin", testTimeoutMs: 12_000 }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, { mode: "standin", intervention: "steer", overrideRefusals: true, testTimeoutMs: 12000 },
    "the fields the page did not send keep the values the reader chose");
});

test("the write stays in its own key: the reader's thresholds and pi's keys are untouched", async () => {
  await writeSeed({
    defaultTools: ["read", "bash"],
    supervisorTimeouts: { ...DEFAULT_SUPERVISOR_TIMEOUTS, modelNoProgressMs: 900_000, blockedWaitMs: 300_000 },
  });
  const response = await PUT(request("PUT", { mode: "judge", intervention: "stop" }));
  assert.equal(response.status, 200);
  const onDisk = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.deepEqual(onDisk.defaultTools, ["read", "bash"], "pi's own settings survive the write");
  assert.equal(onDisk.supervisorTimeouts.modelNoProgressMs, 900_000,
    "Test Mode never rewrites the thresholds: the reader's patience is waiting for them to switch it off");
  assert.equal(onDisk.supervisorTimeouts.blockedWaitMs, 300_000);
  assert.deepEqual(onDisk.supervisorTestMode, { mode: "judge", intervention: "stop", overrideRefusals: false, testTimeoutMs: 5_000 });
});

test("a value outside the sets is refused with the sentence that names the sets", async () => {
  await writeSeed({ supervisorTimeouts: { ...DEFAULT_SUPERVISOR_TIMEOUTS } });
  const response = await PUT(request("PUT", { mode: "always" }));
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.match(String(body.error ?? ""), /mode/, "the refusal names the field and its values");
  const onDisk = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.equal(onDisk.supervisorTestMode, undefined, "a refused write leaves the record where it was");
});

test("the route answers the requests it does not take", async () => {
  const invalidInterval = await PUT(request("PUT", { testTimeoutMs: 999 }));
  assert.equal(invalidInterval.status, 400, "the route refuses an interval below one second");
  const noJson = await PUT(request("PUT", { mode: "off" }, { host: "localhost", "Content-Type": "text/plain" }));
  assert.equal(noJson.status, 415);
  const badBody = new Request("http://localhost:3000/api/supervisor/test-mode", {
    method: "PUT",
    headers: JSON_HEADERS,
    body: "{",
  });
  assert.equal((await PUT(badBody)).status, 400);
  const untrusted = await PUT(request("PUT", { mode: "off" }, { host: "evil.example", "Content-Type": "application/json" }));
  assert.equal(untrusted.status, 403, "a host the installation did not name cannot put a machine into rehearsal");
});
