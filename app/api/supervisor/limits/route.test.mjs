import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The route that carries the supervisor's evaluator escalation budget into Settings › Pi Supervisor.
 *
 * The write is partial (the panel sends the fields it renders) and touches only the limits record: the
 * thresholds beside it are the reader's everyday patience, and a budget write that rewrote them is a
 * machine that stops watching at numbers the reader never chose. The default answer is the shipped
 * budget, not a copy the page keeps.
 */

// The settings module reads and writes the canonical pi-desk-conf.json (via PI_DESK_CONFIG_PATH).
// Point that path at a throwaway file before importing the route: without it, every PUT below lands in
// the checkout's real config and moves the machine's supervisor budget for the next live session.
const root = await mkdtemp(path.join(os.tmpdir(), "pi-web-supervisor-limits-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousConfigPath = process.env.PI_DESK_CONFIG_PATH;
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_DESK_CONFIG_PATH = path.join(root, "pi-desk-conf.json");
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
  await rm(root, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET, PUT } = await jiti.import("./route.ts");
const { DEFAULT_SUPERVISOR_LIMITS, DEFAULT_SUPERVISOR_TIMEOUTS } = await jiti.import("../../../../lib/supervisor-settings.ts");

// The loopback Host is what the local-only guard reads; without it every PUT is a 403.
const JSON_HEADERS = { host: "localhost", "content-type": "application/json" };
function putRequest(body, url = "http://localhost:3000/api/supervisor/limits") {
  return new Request(url, { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify(body) });
}

test("GET answers the whole budget record", async () => {
  const response = await GET();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { maxAttempts: DEFAULT_SUPERVISOR_LIMITS.maxAttempts });
});

test("PUT saves the reader's number and reads it back whole", async () => {
  const response = await PUT(putRequest({ maxAttempts: 38 }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { maxAttempts: 38 });
  const again = await GET();
  assert.deepEqual(await again.json(), { maxAttempts: 38 });
});

test("PUT refuses a number the budget cannot be", async () => {
  for (const body of [{ maxAttempts: 0 }, { maxAttempts: -5 }, { maxAttempts: 1.5 }, { maxAttempts: 1001 },
    { maxAttempts: "38" }, { maxAttempts: null }, { nonsense: 3 }]) {
    const response = await PUT(putRequest(body));
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  const response = await PUT(new Request("http://localhost:3000/api/supervisor/limits", {
    method: "PUT", headers: { host: "localhost", "content-type": "text/plain" }, body: "maxAttempts=38",
  }));
  assert.equal(response.status, 415);
});

test("the budget write leaves the reader's thresholds alone", async () => {
  const { PUT: putTimeouts } = await jiti.import("../settings/route.ts");
  const saved = await putTimeouts(putRequest({ toolNoProgressMs: 90_000 }));
  assert.equal(saved.status, 200);
  await PUT(putRequest({ maxAttempts: 100 }));
  const timeouts = await (await jiti.import("../settings/route.ts")).GET();
  const body = await timeouts.json();
  assert.equal(body.toolNoProgressMs, 90_000, "the budget write kept the reader's thresholds");
  for (const key of Object.keys(DEFAULT_SUPERVISOR_TIMEOUTS)) {
    assert.equal(typeof body[key], "number", key);
  }
});
