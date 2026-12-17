#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(join(process.cwd(), "package.json"));
const manifestPath = require.resolve("pi-background-tasks/package.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (manifest.version !== "2.6.10") {
  throw new Error(
    "pi-background-tasks sandbox patch expects 2.6.10, found " + String(manifest.version) +
    ". Review the upstream diff before updating this patch.",
  );
}

const packageRoot = dirname(manifestPath);
const extensionPath = join(packageRoot, "dist", "src", "extension.js");
let source = await readFile(extensionPath, "utf8");
const importLines = [
  "import { resolve as resolvePath } from 'node:path';",
  "import { pathToFileURL } from 'node:url';",
].join("\n");
const registryAnchor = "    const registry = new BackgroundTaskRegistry({\n        onChange: () => {";
const registryReplacement = [
  "    let spawnSeatbelted;",
  "    if (process.env.PI_WEB_SANDBOX_BACKGROUND_TASKS === '1') {",
  "        if (process.platform !== 'darwin') {",
  "            throw new Error('PI_WEB_SANDBOX_BACKGROUND_TASKS requires macOS Seatbelt');",
  "        }",
  "        // Resolve from the Pi Desk checkout, not this package file: pnpm stores package",
  "        // files behind symlinks and a relative import would escape into the virtual store.",
  "        const launcherPath = resolvePath(process.cwd(), 'lib', 'sandbox', 'launcher.ts');",
  "        ({ spawnSeatbelted } = await import(pathToFileURL(launcherPath).href));",
  "    }",
  "    const sandboxSpawn = spawnSeatbelted",
  "        ? (command, args, options) => {",
  "            if (typeof options.cwd !== 'string' || options.cwd.length === 0) {",
  "                throw new Error('Sandboxed background task requires an explicit project cwd');",
  "            }",
  "            return spawnSeatbelted(command, args, { ...options, projectRoot: options.cwd });",
  "        }",
  "        : undefined;",
  "    const registry = new BackgroundTaskRegistry({",
  "        ...(sandboxSpawn ? { spawn: sandboxSpawn } : {}),",
  "        onChange: () => {",
].join("\n");

if (source.includes("PI_WEB_SANDBOX_BACKGROUND_TASKS")) {
  if (!source.includes("pathToFileURL") || !source.includes("spawnSeatbelted")) {
    throw new Error("Background task sandbox patch is partially applied; refusing to guess");
  }
  process.stdout.write("background-tasks sandbox patch: already applied\n");
} else {
  if (!source.includes("import { realpathSync } from 'node:fs';")) {
    throw new Error("Unexpected pi-background-tasks extension import layout");
  }
  if (source.split(registryAnchor).length !== 2) {
    throw new Error("Expected exactly one background task registry construction site");
  }
  source = source.replace(
    "import { realpathSync } from 'node:fs';",
    "import { realpathSync } from 'node:fs';\n" + importLines,
  );
  source = source.replace(registryAnchor, registryReplacement);
  await writeFile(extensionPath, source, "utf8");
  process.stdout.write("background-tasks sandbox patch: applied\n");
}
