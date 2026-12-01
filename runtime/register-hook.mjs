// Register the resolver for a plain Node process.
//
// `--import` runs a module; it does not install hooks. The hooks live in
// `runtime/resolve-hook.mjs`, and this is the one-line bridge the launchers, the supervisor and
// the tests pass as `--import`, so the runtime process loads the app's own TypeScript with
// Node's built-in type stripping and no build step.
import { register } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

register("./resolve-hook.mjs", pathToFileURL(`${dirname(fileURLToPath(import.meta.url))}/`).href);
