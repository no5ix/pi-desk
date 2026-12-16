import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sizeLimitToBytes(value) {
  if (typeof value === "number") return value;
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)$/i.exec(value.trim());
  assert.ok(match, `unparseable SizeLimit: ${value}`);
  const units = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
  return Number(match[1]) * units[match[2].toLowerCase()];
}

test("scopes Next.js output file tracing to the pi-web package", async () => {
  const config = await createJiti(import.meta.url).import("../next.config.ts", { default: true });

  assert.equal(config.outputFileTracingRoot, projectRoot);
});

test("raises the proxy body buffer above the upload route's 100 MB request cap", async () => {
  const config = await createJiti(import.meta.url).import("../next.config.ts", { default: true });

  assert.ok(sizeLimitToBytes(config.experimental.proxyClientMaxBodySize) > 100 * 1024 * 1024);
});

test("lets Turbopack collect its own graph, and never turns that off", async () => {
  // `next dev` runs Turbopack in the server process, and a dev server lives for
  // hours; the compile graph is off-limits to the GC unless this is on.
  const config = await createJiti(import.meta.url).import("../next.config.ts", { default: true });

  assert.ok(config.experimental.turbopackGc, "turbopackGc must be on (true, or the object form)");
  // `false` here disables the collection the line above asks for, so it must not
  // come back as a way to "make dev faster".
  assert.notEqual(config.experimental.turbopackMemoryEviction, false);
});


test("never lets `next dev` restart the server on a heap threshold", async () => {
  // The failure this pins: Next's dev monitor calls `process.exit(77)` after a
  // request whose heap is over 80 % of the ceiling, and the `next dev` CLI
  // respawns the server child. The session registry, the running agents and
  // their MCP children live in that child, so a long dev session loses every
  // agent it was running. `lib/dev-memory-restart.test.mjs` pins the Next
  // behaviour this switch is the answer to.
  const config = await createJiti(import.meta.url).import("../next.config.ts", { default: true });

  assert.equal(config.experimental.devMemoryThresholdRestart, false,
    "the dev heap-threshold restart must be off: it kills running agents");
});

test("allows the current Tailscale MagicDNS hostname as a dev origin without pinning one", async (t) => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousHostname = process.env.PI_WEB_TAILSCALE_HOSTNAME;
  process.env.NODE_ENV = "development";
  process.env.PI_WEB_TAILSCALE_HOSTNAME = "macb00kpr0m4.tail7795a5.ts.net";
  t.after(() => {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousHostname === undefined) delete process.env.PI_WEB_TAILSCALE_HOSTNAME;
    else process.env.PI_WEB_TAILSCALE_HOSTNAME = previousHostname;
  });

  const config = await createJiti(import.meta.url, { moduleCache: false }).import("../next.config.ts", { default: true });
  assert.ok(config.allowedDevOrigins.includes("macb00kpr0m4.tail7795a5.ts.net"));
  assert.ok(!config.allowedDevOrigins.includes("macb00kpr0m4.taila0e40f.ts.net"));
});

test("uses a port-scoped output directory for concurrent development servers", async (t) => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousDevDistDir = process.env.PI_WEB_DEV_DIST_DIR;
  process.env.NODE_ENV = "development";
  process.env.PI_WEB_DEV_DIST_DIR = ".next-dev-30142";
  t.after(() => {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousDevDistDir === undefined) delete process.env.PI_WEB_DEV_DIST_DIR;
    else process.env.PI_WEB_DEV_DIST_DIR = previousDevDistDir;
  });

  const config = await createJiti(import.meta.url).import("../next.config.ts", { default: true });
  assert.equal(config.distDir, ".next-dev-30142");
});
