import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");

const {
  DEFAULT_DEV_MAX_OLD_SPACE_MB,
  DEFAULT_DEV_MEMORY_BUDGET_MB,
  DEFAULT_DEV_MEMORY_BUDGET_RATIO,
  DEFAULT_PROD_MAX_OLD_SPACE_MB,
  DEFAULT_PROD_MEMORY_BUDGET_MB,
  DEV_ENV_DEFAULTS,
  MIN_MAX_OLD_SPACE_MB,
  applyDevEnvDefaults,
  applyServerMemoryEnv,
  defaultMemoryBudgetMb,
  exposeGcOption,
  hasMaxOldSpaceOption,
  maxOldSpaceMb,
  nodeOptionsWithServerMemory,
} = require("../bin/server-flags.js");

test("a dev server gets a heap ceiling far below Next's half-of-RAM default", async () => {
  // `next dev` forks the server child with `--max-old-space-size` set to half of
  // physical RAM when nothing else set one. On the machine that measured 18.6 GB
  // of RSS that is 64 GiB, so V8 never compacts and the process keeps the peak.
  const nextDev = await read("../node_modules/next/dist/cli/next-dev.js");
  assert.match(nextDev, /getMaxOldSpaceSize/, "Next's override entry point moved");
  assert.match(nextDev, /nodeOptions\[['"]max-old-space-size['"]\]/, "Next's override moved");
  assert.match(
    nextDev,
    /if \(!maxOldSpaceSize && !process\.env\.NEXT_DISABLE_MEM_OVERRIDE\)/,
    "Next no longer honours an existing NODE_OPTIONS ceiling, so the launcher's flag has no effect",
  );

  assert.ok(DEFAULT_DEV_MAX_OLD_SPACE_MB >= MIN_MAX_OLD_SPACE_MB);
  assert.ok(DEFAULT_DEV_MAX_OLD_SPACE_MB < 4096, "a dev ceiling that big is not a budget");
  assert.equal(maxOldSpaceMb("dev", {}), DEFAULT_DEV_MAX_OLD_SPACE_MB);
  assert.equal(maxOldSpaceMb("start", {}), DEFAULT_PROD_MAX_OLD_SPACE_MB);
});

test("PI_WEB_MAX_OLD_SPACE_SIZE moves the ceiling, and switches it off", () => {
  assert.equal(maxOldSpaceMb("dev", { PI_WEB_MAX_OLD_SPACE_SIZE: "4096" }), 4096);
  assert.equal(maxOldSpaceMb("dev", { PI_WEB_MAX_OLD_SPACE_SIZE: " 4096 " }), 4096);
  for (const off of ["0", "off", "NONE", "default"]) {
    assert.equal(maxOldSpaceMb("dev", { PI_WEB_MAX_OLD_SPACE_SIZE: off }), 0, off);
  }
  assert.equal(maxOldSpaceMb("dev", { PI_WEB_MAX_OLD_SPACE_SIZE: "" }), DEFAULT_DEV_MAX_OLD_SPACE_MB);
});

test("an absurd ceiling is clamped, and a nonsense one falls back", () => {
  assert.equal(maxOldSpaceMb("start", { PI_WEB_MAX_OLD_SPACE_SIZE: "1" }), MIN_MAX_OLD_SPACE_MB);
  assert.equal(maxOldSpaceMb("start", { PI_WEB_MAX_OLD_SPACE_SIZE: String(1024 * 1024) }), 64 * 1024);
  for (const value of ["nonsense", "-20", "NaN"]) {
    assert.equal(maxOldSpaceMb("start", { PI_WEB_MAX_OLD_SPACE_SIZE: value }), DEFAULT_PROD_MAX_OLD_SPACE_MB, value);
  }
});

test("a ceiling the operator set in NODE_OPTIONS wins, in both spellings", () => {
  assert.ok(hasMaxOldSpaceOption("--max-old-space-size=1234"));
  assert.ok(hasMaxOldSpaceOption("--max_old_space_size=1234"));
  assert.ok(hasMaxOldSpaceOption("--throw-deprecation --max-old-space-size 1234"));
  assert.equal(hasMaxOldSpaceOption("--max-heap-size=1234"), false);

  assert.equal(nodeOptionsWithServerMemory({ NODE_OPTIONS: "--max-old-space-size=1234" }, "dev"), "--max-old-space-size=1234");
  assert.equal(nodeOptionsWithServerMemory({ NODE_OPTIONS: "--enable-source-maps" }, "dev"), `--enable-source-maps --max-old-space-size=${DEFAULT_DEV_MAX_OLD_SPACE_MB}`);
  assert.equal(nodeOptionsWithServerMemory({}, "dev"), `--max-old-space-size=${DEFAULT_DEV_MAX_OLD_SPACE_MB}`);
  // Switched off: NODE_OPTIONS is left exactly as it was, so Next's own default applies.
  assert.equal(nodeOptionsWithServerMemory({ NODE_OPTIONS: "--enable-source-maps", PI_WEB_MAX_OLD_SPACE_SIZE: "0" }, "start"), "--enable-source-maps");
});

test("applyServerMemoryEnv writes the ceiling into a spawn env", () => {
  const env = applyServerMemoryEnv({ PATH: "/bin" }, "dev");
  assert.equal(env.NODE_OPTIONS, `--max-old-space-size=${DEFAULT_DEV_MAX_OLD_SPACE_MB}`);
  assert.equal(env.PATH, "/bin");
  // Never two values for one flag: Node refuses to start, and that would be a
  // server that no longer launches at all.
  assert.equal(applyServerMemoryEnv({ NODE_OPTIONS: "--max-old-space-size=999" }, "dev").NODE_OPTIONS, "--max-old-space-size=999");
});

test("dev keeps loaded sessions for minutes, not ten", () => {
  assert.equal(DEV_ENV_DEFAULTS.PI_WEB_IDLE_TIMEOUT_MS, "120000");
  assert.equal(DEV_ENV_DEFAULTS.PI_WEB_MCP_IDLE_MS, "120000");
  const dev = applyDevEnvDefaults({});
  assert.equal(dev.PI_WEB_IDLE_TIMEOUT_MS, "120000");
  // A value the developer set is theirs: the 10-minute warm-keeping stays when
  // someone asks for it, and 0 (keep everything loaded) is respected.
  for (const value of ["600000", "0"]) {
    assert.equal(applyDevEnvDefaults({ PI_WEB_IDLE_TIMEOUT_MS: value }).PI_WEB_IDLE_TIMEOUT_MS, value);
  }
});

test("every way of starting the server sets the ceiling", async () => {
  const pkg = JSON.parse(await read("../package.json"));

  // `npm run dev` must go through the launcher: bare `next dev` is the half-of-RAM heap.
  assert.equal(pkg.scripts.dev, "node scripts/dev-server.mjs");
  const dev = await read("../scripts/dev-server.mjs");
  assert.match(dev, /applyServerMemoryEnv\(\{ \.\.\.process\.env \}, "dev"\)/);
  assert.match(dev, /applyDevEnvDefaults/);

  const web = await read("../scripts/web-dev.mjs");
  assert.match(web, /applyServerMemoryEnv\([\s\S]*"dev"\)/);
  assert.match(web, /applyDevEnvDefaults/);
  const lan = await read("../scripts/lan-server.mjs");
  assert.match(lan, /applyServerMemoryEnv\(env, mode\)/, "dev:lan and start:lan");
  assert.match(lan, /applyDevEnvDefaults\(env\)/);

  const bin = await read("../bin/pi-web.js");
  assert.match(bin, /applyServerMemoryEnv\([\s\S]*"start",?\s*\)/, "the published pi-web command");
  assert.match(bin, /require\("\.\/server-flags"\)/, "the published pi-web command loads the module");

  // The desktop sidecar requires the server in-process, so it sets the ceiling
  // on itself before the server loads (bin/server-flags.js explains why the flag
  // cannot come from a child's execArgv there).
  const sidecar = await read("../desktop/server-launcher.cjs");
  assert.match(sidecar, /setFlagsFromString\(`--max-old-space-size=\$\{/);
  assert.match(sidecar, /hasMaxOldSpaceOption/);
});

test("dev's pressure budget sits below dev's heap ceiling, and follows it", () => {
  // The budget is managed memory (the V8 heap plus its external stores), not RSS,
  // and it is what `callPruners` releases toward - so it is also the valve's own
  // trigger. It used to equal the dev heap ceiling, which made that trigger
  // unreachable: `heapUsed` is under `--max-old-space-size` by definition, so managed
  // memory crossed the budget only once the external stores grew past the headroom V8
  // leaves above the heap. A dev soak measured exactly that: 3.8 GB RSS, 558 MB heap
  // in a 902 MB commit, 307 MB external, 184 MB of ArrayBuffers, and `pressure: none`
  // at every one of 24 samples. The dev valve, the one that protects the machine an
  // agent is working on, never fired. A budget at the ceiling is a valve that fires
  // when V8 is about to stop the world for itself, the one moment releasing cannot help.
  const ceiling = DEFAULT_DEV_MAX_OLD_SPACE_MB;
  const budget = Number(DEV_ENV_DEFAULTS.PI_WEB_MEMORY_BUDGET_MB);
  assert.ok(budget > 0, "dev always has a budget");
  assert.ok(budget < ceiling, `the valve's trigger must be reachable below the heap ceiling (${budget} < ${ceiling})`);
  assert.ok(budget >= MIN_MAX_OLD_SPACE_MB, "and not so low the valve runs continuously");
  assert.ok(budget >= ceiling * 0.5, "and not so low it releases transcripts on a server at rest");
  assert.equal(budget, Math.round(ceiling * DEFAULT_DEV_MEMORY_BUDGET_RATIO), "derived from the ceiling, so a ceiling change moves the target");
});

test("the default pressure budget follows the ceiling the launcher will actually set", () => {
  // The pair has to move together: a 512 MB ceiling with a 1434 MB target is a valve
  // that never fires, and a 512 MB target under a 512 MB ceiling is one that never stops.
  assert.equal(defaultMemoryBudgetMb("dev", { PI_WEB_MAX_OLD_SPACE_SIZE: "4096" }), Math.round(4096 * DEFAULT_DEV_MEMORY_BUDGET_RATIO));
  assert.equal(defaultMemoryBudgetMb("dev", { PI_WEB_MAX_OLD_SPACE_SIZE: "512" }), 512, "never above the ceiling the process runs under");
  assert.equal(defaultMemoryBudgetMb("dev", { PI_WEB_MAX_OLD_SPACE_SIZE: "1" }), MIN_MAX_OLD_SPACE_MB, "a tiny ceiling is clamped up, not down to a budget the valve hammers");
  assert.equal(defaultMemoryBudgetMb("dev", { PI_WEB_MAX_OLD_SPACE_SIZE: "0" }), DEFAULT_DEV_MEMORY_BUDGET_MB, "ceiling off: the explicit default");
  assert.equal(defaultMemoryBudgetMb("start", {}), DEFAULT_PROD_MEMORY_BUDGET_MB, "production keeps an explicit number: it runs on machines of unknown size");
});

test("an operator's PI_WEB_MEMORY_BUDGET_MB is never overwritten by the dev default", () => {
  const env = applyDevEnvDefaults({ PI_WEB_MEMORY_BUDGET_MB: "300" });
  assert.equal(env.PI_WEB_MEMORY_BUDGET_MB, "300", "the number a report quotes is the operator's, not the launcher's");
  assert.equal(applyDevEnvDefaults({}).PI_WEB_MEMORY_BUDGET_MB, DEV_ENV_DEFAULTS.PI_WEB_MEMORY_BUDGET_MB);
  assert.equal(applyDevEnvDefaults({ PI_WEB_MEMORY_BUDGET_MB: "  " }).PI_WEB_MEMORY_BUDGET_MB, DEV_ENV_DEFAULTS.PI_WEB_MEMORY_BUDGET_MB, "blank counts as unset");
});

test("--expose-gc is opt-in, and never added twice", () => {
  // The valve's last step is `global.gc()`, and the measured cost of having it off is
  // honest reporting: a soak run with `gcAvailable: false` printed `collected`
  // identical to `settled` (307 MB external, 184 MB arrayBuffers, nothing handed
  // back). On by default, the valve would run a full main-thread stop-the-world
  // collection, on a heap of up to the ceiling, inside the request that asked for
  // pressure, on a server that streams events to open tabs. The flag is how the gap
  // between "unreachable" and "uncommitted" gets measured, which is when the pause is
  // worth paying for.
  assert.equal(exposeGcOption({}), "");
  for (const on of ["1", "true", "TRUE", " true "]) assert.equal(exposeGcOption({ PI_WEB_EXPOSE_GC: on }).trim(), "--expose-gc", JSON.stringify(on));
  for (const off of ["0", "false", ""]) assert.equal(exposeGcOption({ PI_WEB_EXPOSE_GC: off }), "", JSON.stringify(off));

  assert.match(applyServerMemoryEnv({ PI_WEB_EXPOSE_GC: "1" }, "dev").NODE_OPTIONS, /--expose-gc/, "asked for: appended to the ceiling");
  assert.match(applyServerMemoryEnv({ PI_WEB_EXPOSE_GC: "1" }, "dev").NODE_OPTIONS, /--max-old-space-size=\d+/, "the ceiling is still there");
  assert.equal(applyServerMemoryEnv({ PI_WEB_EXPOSE_GC: "1", NODE_OPTIONS: "--expose-gc" }, "dev").NODE_OPTIONS, `--expose-gc --max-old-space-size=${DEFAULT_DEV_MAX_OLD_SPACE_MB}`, "the gc flag is never doubled - two of them make Node refuse to start - and the ceiling is still added");
  assert.equal(applyServerMemoryEnv({ NODE_OPTIONS: "--max-old-space-size=1234" }, "dev").NODE_OPTIONS, "--max-old-space-size=1234", "nobody asked, no gc: the operator's ceiling is kept alone");
  assert.equal(applyServerMemoryEnv({ PI_WEB_EXPOSE_GC: "0" }, "dev").NODE_OPTIONS.includes("--expose-gc"), false, "off is off");
});
