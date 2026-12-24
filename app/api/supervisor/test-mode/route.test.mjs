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

// The settings module reads and writes the canonical `pi-desk-conf.json` (via
// PI_DESK_CONFIG_PATH), not an agent-dir settings file. This test must point that path at a
// throwaway file before importing the route: without it, every PUT below lands in the checkout's
// real config and leaves Test Mode enabled for the next live session.
const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-web-supervisor-test-mode-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousConfigPath = process.env.PI_DESK_CONFIG_PATH;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_DESK_CONFIG_PATH = path.join(agentDir, "pi-desk-conf.json");
// The checkout's real config, snapshotted before any PUT runs, so a future edit that drops the
// isolation above fails loudly instead of silently arming Test Mode in the repo.
const realConfigPath = path.join(process.cwd(), "pi-desk-conf.json");
let realConfigBefore = null;
try { realConfigBefore = await readFile(realConfigPath, "utf8"); } catch { /* no checkout config to protect */ }
test.after(async () => {
  if (realConfigBefore !== null) {
    assert.equal(await readFile(realConfigPath, "utf8"), realConfigBefore,
      "running this test must not write the checkout's real pi-desk-conf.json");
  }
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousConfigPath === undefined) delete process.env.PI_DESK_CONFIG_PATH;
  else process.env.PI_DESK_CONFIG_PATH = previousConfigPath;
  await rm(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, PUT, dynamic } = await jiti.import("./route.ts");
const { DEFAULT_SUPERVISOR_TIMEOUTS } = await jiti.import("../../../../lib/supervisor-settings.ts");

const settingsPath = path.join(agentDir, "pi-desk-conf.json");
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
  await writeSeed({ version: 1, supervisor: { test: { mode: "off", intervention: "steer", overrideRefusals: true, testTimeoutMs: 5000 } } });
  const response = await PUT(request("PUT", { mode: "standin", testTimeoutMs: 12_000 }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, { mode: "standin", intervention: "steer", overrideRefusals: true, testTimeoutMs: 12000 },
    "the fields the page did not send keep the values the reader chose");
  const onDisk = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.deepEqual(onDisk.supervisor.test, body, "the merged record is what lands in the config file");
});

test("the write stays in its own key: the reader's thresholds and pi's keys are untouched", async () => {
  await writeSeed({
    version: 1,
    unrelatedPreference: "keep me",
    supervisor: {
      timeouts: { ...DEFAULT_SUPERVISOR_TIMEOUTS, modelNoProgressMs: 900_000, blockedWaitMs: 300_000 },
      test: { mode: "off", intervention: "stop", overrideRefusals: false, testTimeoutMs: 5000 },
    },
  });
  const response = await PUT(request("PUT", { mode: "judge", intervention: "stop" }));
  assert.equal(response.status, 200);
  const onDisk = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.equal(onDisk.unrelatedPreference, "keep me", "keys outside supervisor survive the write");
  assert.equal(onDisk.supervisor.timeouts.modelNoProgressMs, 900_000,
    "Test Mode never rewrites the thresholds: the reader's patience is waiting for them to switch it off");
  assert.equal(onDisk.supervisor.timeouts.blockedWaitMs, 300_000);
  assert.deepEqual(onDisk.supervisor.test, { mode: "judge", intervention: "stop", overrideRefusals: false, testTimeoutMs: 5_000 });
});

test("a value outside the sets is refused with the sentence that names the sets", async () => {
  const seed = { version: 1, supervisor: { timeouts: { ...DEFAULT_SUPERVISOR_TIMEOUTS }, test: { mode: "off", intervention: "stop", overrideRefusals: false, testTimeoutMs: 5000 } } };
  await writeSeed(seed);
  const response = await PUT(request("PUT", { mode: "always" }));
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.match(String(body.error ?? ""), /mode/, "the refusal names the field and its values");
  assert.equal(await readFile(settingsPath, "utf8"), JSON.stringify(seed),
    "a refused write leaves the record where it was");
});

test("the route answers the requests it does not take", async () => {
  const seed = { version: 1, supervisor: { test: { mode: "off", intervention: "stop", overrideRefusals: false, testTimeoutMs: 5000 } } };
  await writeSeed(seed);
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
  assert.equal(await readFile(settingsPath, "utf8"), JSON.stringify(seed),
    "none of the refused requests writes the record");
});
