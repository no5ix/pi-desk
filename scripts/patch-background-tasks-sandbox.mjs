#!/usr/bin/env node
import { copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const checkoutRoot = process.cwd();
const require = createRequire(join(checkoutRoot, "package.json"));
const manifestPath = require.resolve("pi-background-tasks/package.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (manifest.version !== "2.6.10") {
  throw new Error(
    "Pi Desk's background-task fork expects pi-background-tasks@2.6.10, found " +
    String(manifest.version) + ". Review the upstream diff before updating this fork.",
  );
}

const packageRoot = join(manifestPath, "..");
const sourceDist = join(packageRoot, "dist");
const forkRoot = join(checkoutRoot, "node_modules", ".cache", "pi-background-tasks-sandbox");
const forkDist = join(forkRoot, "dist");
await rm(forkRoot, { recursive: true, force: true });
await mkdir(forkRoot, { recursive: true });
await cp(sourceDist, forkDist, { recursive: true });
await copyFile(join(packageRoot, "LICENSE"), join(forkRoot, "LICENSE"));
await copyFile(join(packageRoot, "THIRD_PARTY_NOTICES.md"), join(forkRoot, "THIRD_PARTY_NOTICES.md"));

const extensionPath = join(forkDist, "src", "extension.js");
let source = await readFile(extensionPath, "utf8");
const marker = "PI_WEB_SANDBOX_BACKGROUND_TASKS";
const importAnchor = /import\s+\{\s*realpathSync\s*\}\s+from\s+['"]node:fs['"];?/;
const registryAnchor = /const registry = new BackgroundTaskRegistry\(\{\s*onChange: \(\) => \{/;
const importLines = [
  "import { resolve as resolvePath } from 'node:path';",
  "import { pathToFileURL } from 'node:url';",
].join("\n");
const registryReplacement = [
  "let spawnSeatbelted;",
  "if (process.env.PI_WEB_SANDBOX_BACKGROUND_TASKS === '1') {",
  "    if (process.platform !== 'darwin') {",
  "        throw new Error('PI_WEB_SANDBOX_BACKGROUND_TASKS requires macOS Seatbelt');",
  "    }",
  "    // Resolve from the Pi Desk checkout. The copied package is deliberately self-contained.",
  "    const launcherPath = resolvePath(process.cwd(), 'lib', 'sandbox', 'launcher.ts');",
  "    ({ spawnSeatbelted } = await import(pathToFileURL(launcherPath).href));",
  "}",
  "const sandboxSpawn = spawnSeatbelted",
  "    ? (command, args, options) => {",
  "        if (typeof options.cwd !== 'string' || options.cwd.length === 0) {",
  "            throw new Error('Sandboxed background task requires an explicit project cwd');",
  "        }",
  "        return spawnSeatbelted(command, args, { ...options, projectRoot: options.cwd });",
  "    }",
  "    : undefined;",
  "const registry = new BackgroundTaskRegistry({",
  "    ...(sandboxSpawn ? { spawn: sandboxSpawn } : {}),",
  "    onChange: () => {",
].join("\n");

const importMatches = [...source.matchAll(new RegExp(importAnchor.source, "g"))];
const registryMatches = [...source.matchAll(new RegExp(registryAnchor.source, "g"))];
if (importMatches.length !== 1 || registryMatches.length !== 1) {
  throw new Error("Unexpected pi-background-tasks 2.6.10 extension layout; refusing an unsafe fork patch");
}
source = source.replace(importAnchor, (match) => match + "\n" + importLines);
source = source.replace(registryAnchor, registryReplacement);
await writeFile(extensionPath, source, "utf8");
process.stdout.write("Pi Desk background-task fork: copied and Seatbelt spawn adapter applied\n");
