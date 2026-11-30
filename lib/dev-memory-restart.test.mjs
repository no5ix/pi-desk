// The Next behaviour the memory-restart fix is built on, pinned against the
// installed package.
//
// `next dev` restarts its own server child when the heap passes a threshold,
// and the whole app runtime — the session registry, the running agents, their
// MCP children — lives in that child. The fix is the config switch
// (`experimental.devMemoryThresholdRestart: false`, asserted in
// `lib/next-config.test.mjs`). A switch is only worth what the dependency that
// honours it is worth: an upgrade that renames the option, moves the check, or
// adds a second restart path re-introduces "my agents stopped after a few
// hours" with a green test suite. So this file reads the installed Next and
// pins the mechanism, one assertion per link in the chain:
//
//   1. the check runs after every request and compares heap to 0.8 × the limit;
//   2. over the line it exits with RESTART_EXIT_CODE;
//   3. the `next dev` CLI respawns the child on that code;
//   4. the switch is read from `experimental.devMemoryThresholdRestart`, and
//      only `false` turns it off (`!== false`, so a missing value is "on");
//   5. the check is dev-only, so production keeps Next's shutdown semantics.
//
// A failure here means "look at Next's restart path again", not "delete the
// assertion".

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import test from "node:test";

const require = createRequire(import.meta.url);

async function nextSource(relative) {
  const entry = require.resolve(`next/dist/${relative}`);
  return { source: await readFile(entry, "utf8"), entry };
}

test("the dev heap check compares used heap to 80 % of the V8 limit", async () => {
  const { source } = await nextSource("server/lib/utils.js");
  assert.match(
    source,
    /used_heap_size\s*>\s*0\.8\s*\*\s*heapStatistics\.heap_size_limit/,
    "Next's dev memory monitor compares used_heap_size to 0.8 × heap_size_limit; the fix's threshold math (lib/server-memory.ts) is stated against that line",
  );
  assert.match(source, /const RESTART_EXIT_CODE\s*=\s*77/, "the restart exit code is 77");
});

test("the dev memory check runs on the request path and exits the server process", async () => {
  const { source } = await nextSource("server/lib/start-server.js");
  // Inside requestListener's `finally`: every completed request is a chance to
  // kill the process. This is why the app's own SSE and long-poll traffic makes
  // the restart likely, not rare.
  assert.match(source, /const memoryRestartStats = .*getMemoryRestartStats/, "the check runs per request");
  assert.match(source, /Server is approaching the used memory threshold, restarting/, "the log line operators see when agents die");
  const checkIndex = source.indexOf("getMemoryRestartStats");
  const exitIndex = source.indexOf("process.exit(_utils.RESTART_EXIT_CODE)", checkIndex);
  assert.ok(exitIndex > checkIndex, "the check is followed by process.exit(RESTART_EXIT_CODE)");
  // The opt-out is read back from the dev init result, so the config switch is
  // wired into the same variable the request path reads.
  assert.match(source, /devMemoryThresholdRestart = initResult\.devMemoryThresholdRestart/, "the switch reaches the request path");
});

test("the `next dev` CLI respawns the server child on the restart code", async () => {
  const { source } = await nextSource("cli/next-dev.js");
  assert.match(source, /code === _utils\.RESTART_EXIT_CODE/, "the CLI treats 77 as a restart, not a crash");
  // The child inherits a heap ceiling of half of physical RAM unless NODE_OPTIONS
  // already set one — the 10 GB story bin/server-flags.js exists for.
  assert.match(source, /totalMemInMB \* 0\.5/, "next dev defaults the child's heap to half of RAM");
});

test("only `false` disables the policy, and the check is dev-only", async () => {
  const { source: router } = await nextSource("server/lib/router-server.js");
  assert.match(
    router,
    /devMemoryThresholdRestart\)\s*!==\s*false/,
    "the switch is `!== false`: an absent value leaves the policy on, so the app must set false explicitly",
  );

  const { source: utils } = await nextSource("server/lib/utils.js");
  assert.match(utils, /if \(!isDev \|\| !devMemoryThresholdRestart\)/, "the check returns early outside dev: `npm start` keeps Next's own shutdown semantics");

  const { source: schema } = await nextSource("server/config-schema.js");
  assert.match(schema, /devMemoryThresholdRestart: .*\.boolean\(\)\.optional\(\)/, "the installed Next validates the option, so a typo would be reported");
});
