// Node's resolver, widened to what the app's TypeScript already writes.
//
// The Pi SDK runtime process is a plain Node process that loads the app's own
// TypeScript modules (`lib/rpc-manager.ts` and everything it reaches) with
// Node's built-in type stripping. Node resolves ES modules by URL, so three
// things the app relies on do not resolve out of the box:
//
//   - extensionless relative specifiers (`"./session-reader"`,
//     `"../bin/…"`) - tsconfig `moduleResolution: "bundler"` allows them and
//     the app uses them throughout;
//   - the `@/*` path alias (`"@/lib/…"`, tsconfig `paths`);
//   - `".js"` specifiers that point at a `".ts"` file
//     (`allowImportingTsExtensions` in the app's tsconfig);
//   - a JSON import with no import attribute (`import p from "./x.json"`),
//     which the bundler allows and Node answers with
//     `ERR_IMPORT_ATTRIBUTE_MISSING` - the `load` hook below turns the file
//     into a module with the JSON as its default export, the same shape.
//
// This hook fills exactly those gaps and nothing else: a specifier Node can
// already resolve is left to Node, so packages, builtins and real files keep
// Node's own semantics. The runtime never transpiles: type stripping removes
// annotations, and the app's `lib`/`app` TypeScript has no enums, namespaces
// or decorators (pinned by `runtime/type-stripping.test.mjs`).
//
// Registered with `module.register()` from the runtime entry, and used by the
// tests that load runtime modules under plain Node.
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_ROOT = process.env.PI_RUNTIME_PROJECT_ROOT
  ?? fileURLToPath(new URL("..", import.meta.url));

/** Suffixes tried for a specifier with no extension, in app-resolution order. */
const CANDIDATE_SUFFIXES = ["", ".ts", ".tsx", ".js", ".mjs", ".json", "/index.ts", "/index.js", "/index.mjs"];

function firstExisting(base, suffixes) {
  for (const suffix of suffixes) {
    const candidate = base + suffix;
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not there: try the next suffix.
    }
  }
  return null;
}

function resolveFile(specifier, context, nextResolve) {
  // Builtins, packages, data/blob URLs and absolute URLs are Node's business.
  if (!specifier.startsWith(".") && !specifier.startsWith("@/") && !specifier.startsWith("/")) {
    return nextResolve(specifier, context);
  }
  if (specifier.startsWith("@/")) {
    const base = join(PROJECT_ROOT, specifier.slice(2));
    const found = firstExisting(base, CANDIDATE_SUFFIXES);
    if (found) return { url: pathToFileURL(found).href, shortCircuit: true };
    return nextResolve(specifier, context);
  }
  const parent = context.parentURL;
  if (!parent?.startsWith("file:")) return nextResolve(specifier, context);
  const base = join(dirname(fileURLToPath(parent)), specifier);
  const found = firstExisting(base, CANDIDATE_SUFFIXES);
  if (found) return { url: pathToFileURL(found).href, shortCircuit: true };
  return nextResolve(specifier, context);
}

async function loadFile(url, context, nextLoad) {
  if (url.startsWith("file:") && url.endsWith(".json") && !context.importAttributes?.type) {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(fileURLToPath(url), "utf8");
    // Valid JSON, evaluated by the module system: the bundler gives the parsed
    // value as the default export, and that is what the app's imports expect.
    const value = JSON.parse(text);
    return {
      format: "module",
      source: `export default ${JSON.stringify(value)};\n`,
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}

export function initialize() {
  // Nothing to configure: the project root is this checkout.
}

export const resolve = resolveFile;
export const load = loadFile;
