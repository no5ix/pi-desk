// A reproducible memory soak against a running pi-desk server.
//
// The overnight OOM reports describe a process that grew while nobody was looking. A heap
// snapshot at 3 a.m. is not available, so the only usable instrument is a load that exercises
// the paths a real night exercises, sampled through the app's own meter
// (lib/server-memory.ts via GET /api/agent/debug?memory=1), with the numbers printed per phase.
//
// What it drives, in order, one round at a time:
//
//   poll      the sidebar's session-list polling (the route every open tab hits, many times a minute)
//   detail    opening a dozen sessions in the viewer (the read-only view cache, lib/session-reader.ts)
//   running   the visible-tab poll (`/api/agent/running`, the hot route)
//   models    the model catalog route (the SDK's ModelRuntime path)
//   skills    the skills route (loads the SDK's skill scanner)
//   index     artifacts search, file index, the calendar (the long-lived caches that grow per project)
//   navigate  the app document (Server Component render, Turbopack module graph)
//   sse       several event streams opened and abandoned mid-stream (the disconnected-client path)
//   bodies    concurrent large JSON request bodies (proxy body buffering, next.config.ts)
//
// Every phase is read-only except `bodies`, which posts to a route that parses and ignores the
// body, and `sse`, which opens and aborts streams. Nothing here writes to the user's files.
//
// Usage:
//   node scripts/memory-soak.mjs --base-url http://127.0.0.1:30143 [--rounds 2] [--sse 6]
//     [--body-mb 24] [--body-concurrency 4] [--detail 12] [--poll 20] [--label before]
//
// Memory figures are the server's own, in MB: rss, heapUsed, heapTotal, external, arrayBuffers
// and the meter's `managedBytes` (heapTotal + external). RSS on macOS counts read-only library
// mappings, so read `managedBytes` for what the process can release and RSS for what the OS sees.

import assert from "node:assert/strict";

const MB = 1024 * 1024;

function parseArgs(argv) {
  const options = {
    baseUrl: "http://127.0.0.1:30143",
    rounds: 2,
    poll: 20,
    detail: 12,
    sse: 6,
    bodyMb: 24,
    bodyConcurrency: 4,
    label: "run",
    settleMs: 4_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--base-url") options.baseUrl = next();
    else if (arg === "--rounds") options.rounds = Number(next());
    else if (arg === "--poll") options.poll = Number(next());
    else if (arg === "--detail") options.detail = Number(next());
    else if (arg === "--sse") options.sse = Number(next());
    else if (arg === "--body-mb") options.bodyMb = Number(next());
    else if (arg === "--body-concurrency") options.bodyConcurrency = Number(next());
    else if (arg === "--label") options.label = next();
    else if (arg === "--settle-ms") options.settleMs = Number(next());
    else if (arg === "--help") {
      console.log("usage: node scripts/memory-soak.mjs --base-url URL [--rounds N] [--sse N] [--body-mb N] [--body-concurrency N] [--label NAME]");
      process.exit(0);
    } else throw new Error(`unknown argument ${arg}`);
  }
  for (const key of ["rounds", "poll", "detail", "sse", "bodyMb", "bodyConcurrency", "settleMs"]) {
    assert.ok(Number.isFinite(options[key]) && options[key] >= 0, `--${key} must be a number`);
  }
  assert.ok(options.bodyMb <= 200, "--body-mb is capped at 200 so the harness cannot be the OOM");
  return options;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(baseUrl, path, init, timeoutMs = 120_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(new URL(path, baseUrl), { ...init, signal: controller.signal, redirect: "manual" });
    const text = await response.text();
    return { status: response.status, body: text };
  } finally {
    clearTimeout(timer);
  }
}

/** The app's own meter. Every figure in the report comes from here, never from the harness. */
async function sample(baseUrl, label, extra = "") {
  const response = await get(baseUrl, `/api/agent/debug?memory=1${extra}`);
  if (response.status !== 200) throw new Error(`meter at ${label}: HTTP ${response.status}`);
  const memory = JSON.parse(response.body).server?.memory;
  if (!memory) throw new Error(`meter at ${label}: no memory block (is the server on ${baseUrl}?)`);
  const row = {
    label,
    rss: memory.rss / MB,
    heapUsed: memory.heapUsed / MB,
    heapTotal: memory.heapTotal / MB,
    external: memory.external / MB,
    arrayBuffers: memory.arrayBuffers / MB,
    managed: memory.managedBytes / MB,
    heapLimit: memory.heapLimit / MB,
    budget: memory.budgetMb,
    overBudget: memory.overBudget,
    gcAvailable: memory.gcAvailable,
    samples: memory.samples,
    runtimeRss: (memory.buckets.find((bucket) => bucket.name.startsWith("sessions.live"))?.bytes ?? 0) / MB,
    streamsQueued: (memory.buckets.find((bucket) => bucket.name === "streams.queued")?.bytes ?? 0) / MB,
    caches: Object.fromEntries(memory.buckets.map((bucket) => [bucket.name, Math.round(bucket.count)])),
  };
  const line = (n) => n.toFixed(1).padStart(9);
  console.log(
    `  ${label.padEnd(14)} rss=${line(row.rss)} heapUsed=${line(row.heapUsed)} heapTotal=${line(row.heapTotal)}`
    + ` external=${line(row.external)} arrayBuffers=${line(row.arrayBuffers)} managed=${line(row.managed)}`
    + ` | runtime rss=${line(row.runtimeRss)} streams=${row.streamsQueued.toFixed(1)}`,
  );
  return row;
}

async function listSessionIds(baseUrl, wanted) {
  const response = await get(baseUrl, "/api/sessions");
  if (response.status !== 200) throw new Error(`session list: HTTP ${response.status}`);
  const parsed = JSON.parse(response.body);
  const rows = Array.isArray(parsed) ? parsed : (parsed.sessions ?? parsed.data ?? []);
  return rows.slice(0, wanted).map((row) => row.id).filter(Boolean);
}

async function phasePoll(baseUrl, count) {
  for (let i = 0; i < count; i += 1) await get(baseUrl, "/api/sessions");
  await Promise.all(Array.from({ length: 6 }, () => get(baseUrl, "/api/sessions")));
}

async function phaseDetail(baseUrl, ids) {
  for (const id of ids) await get(baseUrl, `/api/sessions/${id}`);
  // The paginated window of the same sessions: the loaded-window and view caches.
  for (const id of ids.slice(0, Math.max(1, Math.floor(ids.length / 2)))) {
    await get(baseUrl, `/api/sessions/${id}/context?leafId=missing-on-purpose`);
  }
}

async function phaseRunning(baseUrl, count) {
  for (let i = 0; i < count; i += 1) await get(baseUrl, "/api/agent/running");
}

async function phaseHeavy(baseUrl) {
  await get(baseUrl, "/api/models");
  await get(baseUrl, "/api/models/nonchat");
  await get(baseUrl, "/api/skills");
  await get(baseUrl, "/api/agent/tasks");
}

async function phaseIndex(baseUrl) {
  await get(baseUrl, "/api/artifacts?q=a");
  const home = (await get(baseUrl, "/api/home")).body;
  const cwd = JSON.parse(home).home;
  await get(baseUrl, `/api/file-index?cwd=${encodeURIComponent(cwd)}`);
  const now = Date.now();
  await get(baseUrl, `/api/calendar?from=${now - 7 * 864e5}&to=${now}`);
}

async function phaseNavigate(baseUrl, count) {
  for (let i = 0; i < count; i += 1) await get(baseUrl, "/");
}

/** Open event streams, read a little, then abandon them mid-stream. */
async function phaseSse(baseUrl, ids, count) {
  const streams = [];
  for (let i = 0; i < count; i += 1) {
    const id = ids[i % Math.max(1, ids.length)] || "00000000-0000-0000-0000-000000000000";
    const controller = new AbortController();
    const started = fetch(new URL(`/api/agent/${id}/events`, baseUrl), { signal: controller.signal }).then(async (response) => {
      const reader = response.body?.getReader();
      let chunks = 0;
      try {
        while (reader && chunks < 8) {
          const chunk = await Promise.race([
            reader.read(),
            new Promise((resolve) => setTimeout(() => resolve({ done: true }), 1_500)),
          ]);
          if (chunk.done) break;
          chunks += 1;
        }
      } catch {
        // Aborted on purpose.
      }
      return chunks;
    }).catch(() => 0);
    streams.push({ controller, started });
  }
  await sleep(3_000);
  for (const stream of streams) stream.controller.abort();
  await Promise.all(streams.map((stream) => stream.started));
  await sleep(1_000);
}

/**
 * Large request bodies. `proxy.ts` matches `/api/:path*`, and Next buffers a proxied request
 * body up to `experimental.proxyClientMaxBodySize`; the lease route parses JSON and ignores a
 * body it does not understand, so this measures the buffering path with no side effects.
 */
async function phaseBodies(baseUrl, ids, mb, concurrency) {
  const payload = JSON.stringify({ note: "x".repeat(Math.round(mb * 1024 * 1024)) });
  const id = ids[0] || "00000000-0000-0000-0000-000000000000";
  const posts = Array.from({ length: concurrency }, () =>
    get(baseUrl, `/api/agent/${id}/lease`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    }, 180_000));
  const results = await Promise.all(posts);
  const statuses = results.map((result) => result.status).join(",");
  console.log(`  bodies: ${concurrency} concurrent ${mb} MB posts → HTTP ${statuses}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { baseUrl } = options;
  const health = await get(baseUrl, "/api/home", undefined, 30_000);
  if (health.status !== 200) throw new Error(`no server at ${baseUrl} (HTTP ${health.status})`);

  console.log(`\n=== memory soak [${options.label}] against ${baseUrl} ===`);
  console.log(`  rounds=${options.rounds} poll=${options.poll} detail=${options.detail} sse=${options.sse} bodies=${options.bodyConcurrency}x${options.bodyMb}MB`);

  const ids = await listSessionIds(baseUrl, Math.max(options.detail, options.sse, 1));
  console.log(`  driving ${ids.length} of the user's sessions (read-only)`);

  const rows = [];
  rows.push(await sample(baseUrl, "start"));
  for (let round = 1; round <= options.rounds; round += 1) {
    console.log(`- round ${round}`);
    await phasePoll(baseUrl, options.poll);
    rows.push(await sample(baseUrl, `r${round}:poll`));
    await phaseDetail(baseUrl, ids);
    rows.push(await sample(baseUrl, `r${round}:detail`));
    await phaseRunning(baseUrl, 12);
    rows.push(await sample(baseUrl, `r${round}:running`));
    await phaseHeavy(baseUrl);
    rows.push(await sample(baseUrl, `r${round}:heavy`));
    await phaseIndex(baseUrl);
    rows.push(await sample(baseUrl, `r${round}:index`));
    await phaseNavigate(baseUrl, 8);
    rows.push(await sample(baseUrl, `r${round}:navigate`));
    await phaseSse(baseUrl, ids, options.sse);
    rows.push(await sample(baseUrl, `r${round}:sse`));
    await phaseBodies(baseUrl, ids, options.bodyMb, options.bodyConcurrency);
    rows.push(await sample(baseUrl, `r${round}:bodies`));
  }
  await sleep(options.settleMs);
  rows.push(await sample(baseUrl, "settled"));
  // Ask for a collection when the server can do one (`--expose-gc`): the gap between
  // "settled" and "collected" is what the heap was holding that was already unreachable.
  const collected = await sample(baseUrl, "collected", "&gc=1");
  rows.push(collected);

  const peak = (key) => Math.max(...rows.map((row) => row[key]));
  const first = rows[0];
  const settled = rows.find((row) => row.label === "settled");
  console.log("\n  --- the round summary ---");
  for (const key of ["rss", "heapUsed", "heapTotal", "external", "arrayBuffers", "managed"]) {
    console.log(`  ${key.padEnd(13)} start=${first[key].toFixed(1).padStart(8)} peak=${peak(key).toFixed(1).padStart(8)} settled=${settled[key].toFixed(1).padStart(8)} retained=${(settled[key] - first[key]).toFixed(1).padStart(8)}`);
  }
  console.log(`  meter: budget=${settled.budget} MB heapLimit=${settled.heapLimit.toFixed(0)} MB overBudget=${settled.overBudget} gcAvailable=${settled.gcAvailable} samples=${settled.samples}`);
  console.log("  buckets (settled):", JSON.stringify(settled.caches));
  const pressure = JSON.parse((await get(baseUrl, "/api/agent/debug?memory=1")).body).server?.memory?.pressure;
  console.log("  last pressure run:", pressure ? JSON.stringify(pressure) : "none");
  console.log(`\n=== soak [${options.label}] complete ===\n`);
}

main().catch((error) => {
  console.error(`[memory-soak] ${error instanceof Error ? error.stack : error}`);
  process.exit(1);
});
