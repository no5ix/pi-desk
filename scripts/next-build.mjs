// The heap budget of `npm run build` (webpack).
//
// A production build runs webpack inside the Next CLI process, and with no ceiling
// that process gets V8's default (~4 GB on this machine): measured on the
// test-merge checkout, the build died 31 s into "Creating an optimized production
// build" with "FATAL ERROR: Ineffective mark-compacts near heap limit" at 4 087 MB.
// The heap is legitimately large there: the module graph, the minifier and the
// `.next/cache/webpack` packs (1.8 GB measured) are all live at once. A budget,
// not the default, is what makes the build fail (or pass) at a number we chose -
// the same discipline bin/server-flags.js applies to the server's entry points
// (dev, start); `npm run build` was the entry point that had none.
//
// The number goes into NODE_OPTIONS, so every child the build spawns (webpack
// workers, loaders, plugins) inherits it, not only the CLI. PI_WEB_MAX_OLD_SPACE_SIZE
// moves it (0/off leaves V8's own default), and a ceiling the operator already set
// in NODE_OPTIONS wins over ours - scripts/server-flags.test.mjs pins all of it.
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { getNextNodeArgs } = require("../bin/pi-web-node-args.js");
const { resolveNextBin } = require("../bin/next-launch.js");
const { applyServerMemoryEnv, maxOldSpaceMb } = require("../bin/server-flags.js");

const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A launcher problem is one line with the fix, never a Node stack. */
function fail(message) {
  console.error(`[pi-web] ${message}`);
  process.exit(1);
}

const env = applyServerMemoryEnv({ ...process.env }, "build");
const heapMb = maxOldSpaceMb("build", env);
console.log(
  `[pi-web] production build heap ceiling: ${heapMb > 0 ? `${heapMb} MB` : "V8's own default"}`
  + " · PI_WEB_MAX_OLD_SPACE_SIZE overrides",
);

let nextBin;
try {
  nextBin = resolveNextBin(pkgDir);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

// The script is the production webpack build; arguments after it
// (`npm run build -- --profile`) belong to Next.
const child = spawn(
  process.execPath,
  getNextNodeArgs(nextBin, ["build", "--webpack", ...process.argv.slice(2)]),
  { cwd: pkgDir, env, stdio: "inherit" },
);

// Ctrl-C reaches both processes through the foreground group; forwarding the
// signal covers a kill of the launcher alone.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("error", (error) => {
  fail(`next build failed to start: ${error instanceof Error ? error.message : String(error)}`);
});
child.on("exit", (code, signal) => {
  process.exit(signal ? 1 : (code ?? 1));
});
