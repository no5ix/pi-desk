import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Two routes every visible tab polls, and the two numbers that made them worth
// measuring: importing `lib/subagent-runtime.ts` into a route costs **+157 MB of RSS
// and +392 ms of module load over the SDK import alone** (a bare `import(
// "@earendil-works/pi-coding-agent")` measured 46 MB to 139 MB on a fresh process, and
// loading the subagent chain on top of it took RSS to ~295 MB and heapUsed to 112 MB),
// because that module pulls in the SDK's AgentSession factory, the profile resolver,
// the prompt planner, the skills binding and the input loader.
//
// The cost was also paying for nothing. The subagent run map is built in the **Pi SDK
// runtime** process; read in the Next.js web process the map is always empty, so
// `GET /api/agent/running` answered "no subagents active" for every session and
// `GET /api/agent/[id]/lease` did the same for the page's stream-keep hint
// (`shouldKeepStream` in lib/agent-event-connection.ts) — a silent loss of the
// sidebar's completion gate, not only a memory problem.
//
// The pin is the pair: the hot routes ask the runtime client, and nothing in them
// reaches for the module that owns the map.

const HOT_ROUTES = [
  "app/api/agent/running/route.ts",
  "app/api/agent/[id]/lease/route.ts",
];

test("the polled agent routes never import the subagent run map", async () => {
  for (const file of HOT_ROUTES) {
    const source = await readFile(file, "utf8");
    assert.ok(
      !/from\s+"@\/lib\/subagent-runtime"/.test(source),
      `${file}: importing lib/subagent-runtime.ts puts the whole SDK session-creation chain into a route every visible tab polls (+157 MB measured) — and the map it reads is built in the runtime process, so in this process the answer is always empty`,
    );
  }
});

test("the routes ask the runtime, which is where the runs are", async () => {
  const running = await readFile("app/api/agent/running/route.ts", "utf8");
  assert.match(
    running,
    /getSessionIdsWithUnsettledSubagentRuns[\s\S]{0,400}\} from "@\/lib\/runtime-client"/,
    "the running snapshot takes the subagent answer from the runtime client",
  );

  const lease = await readFile("app/api/agent/[id]/lease/route.ts", "utf8");
  assert.match(lease, /getSessionIdsWithUnsettledSubagentRuns\(\)\.includes\(id\)/,
    "the lease route answers the same question from the runtime client's cached status: the map in this process is always empty, and a per-lease round trip would put a runtime call on a route every open tab polls");

  // The runtime client exports both, with the names the routes use.
  const client = await readFile("lib/runtime-client.ts", "utf8");
  for (const name of ["getSessionIdsWithUnsettledSubagentRuns", "hasUnsettledSubagentRun"]) {
    assert.match(client, new RegExp(`export (async )?function ${name}\\b`), `lib/runtime-client.ts exports ${name}`);
  }
  // The cached answer must not be a fresh runtime call: the two routes are polled by
  // every visible tab, and the cache is what makes asking the runtime cheap there.
  const cachedBody = client.slice(
    client.indexOf("export function getSessionIdsWithUnsettledSubagentRuns"),
    client.indexOf("export function getSessionIdsWithUnsettledSubagentRuns") + 420,
  );
  assert.ok(!/await requestRuntime\(/.test(cachedBody), "the polled routes read the client's cached status, they do not open a runtime round trip");

  // The module that owns the map keeps the same names, so the swap is signature-
  // compatible and the runtime's own callers are untouched.
  const owner = await readFile("lib/subagent-runtime.ts", "utf8");
  for (const name of ["getSessionIdsWithUnsettledSubagentRuns", "hasUnsettledSubagentRun"]) {
    assert.match(owner, new RegExp(`export (async )?function ${name}\\b`), `lib/subagent-runtime.ts still exports ${name}`);
  }
});
