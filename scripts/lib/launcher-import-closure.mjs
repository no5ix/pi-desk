import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Expands a launcher fixture's file list by walking each file's relative imports
 * (./ and ../). The hand-written closure lists rot silently whenever a module
 * joins the launcher import chain - the sandbox's Sentinel layer is the current
 * example - and then every launcher test dies in Node's ESM resolver
 * (ERR_MODULE_NOT_FOUND) for the wrong reason, the exact loader stack the
 * 'no installed dependencies' test exists to catch. Walking from the entries keeps
 * the fixture honest no matter how the chain moves.
 */
export async function launcherImportClosure(rootUrl, entries) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    let source;
    try {
      source = await readFile(new URL(file, rootUrl), "utf8");
    } catch {
      continue;
    }
    seen.add(file);
    for (const match of source.matchAll(/["'](\.[^"']+)["']/g)) {
      const specifier = match[1];
      if (!/\.(mjs|cjs|js|ts)$/.test(specifier)) continue;
      const target = path.posix.normalize(`${path.posix.dirname(file)}/${specifier}`);
      if (!seen.has(target)) queue.push(target);
    }
  }
  return [...seen];
}
