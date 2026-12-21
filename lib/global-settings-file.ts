import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { replaceFileAtomicSync } from "./atomic-file.ts";
import { isRecord } from "./is-record.ts";
import { errorMessage } from "./errors.ts";

// Pi's settings.json is Pi's native configuration. Pi-desk reads and writes
// it directly and does not mirror any of its values into pi-desk-conf.json.

export function getGlobalSettingsPath(agentDir = getAgentDir()): string {
  return join(agentDir, "settings.json");
}

function parseSettings(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  // Match Pi's SettingsManager behavior for empty files and UTF-8 BOMs.
  const text = readFileSync(path, "utf8").replace(/^\\uFEFF/, "");
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SyntaxError(`${path}: ${errorMessage(error)}`);
  }
  if (!isRecord(parsed)) throw new Error("Invalid settings.json: expected an object");
  return parsed;
}

/** The raw defaultTools entries, including +name / -name modifiers. */
export function defaultToolEntries(settings: Record<string, unknown>): string[] | undefined {
  if (settings.defaultTools === undefined) return undefined;
  if (
    !Array.isArray(settings.defaultTools)
    || settings.defaultTools.some((name) => typeof name !== "string")
  ) {
    throw new Error("Invalid settings.json: defaultTools must be an array of strings");
  }
  return [...settings.defaultTools as string[]];
}

/** Read Pi's native settings under the file lock; a missing file remains uncreated. */
export async function readGlobalSettings<T>(
  settingsPath: string,
  read: (settings: Record<string, unknown>) => T,
): Promise<T> {
  if (!existsSync(settingsPath)) return read({});
  const release = await lockfile.lock(settingsPath, { realpath: false, retries: 10 });
  try {
    return read(parseSettings(settingsPath));
  } finally {
    await release();
  }
}

/**
 * Change Pi's native settings under the file lock. Pi-desk-owned preferences
 * are stored separately and are never projected into this file or vice versa.
 */
export async function updateGlobalSettings<T>(
  settingsPath: string,
  update: (settings: Record<string, unknown>) => T,
): Promise<T> {
  mkdirSync(dirname(settingsPath), { recursive: true });
  try {
    writeFileSync(settingsPath, "{}", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const release = await lockfile.lock(settingsPath, { realpath: false, retries: 10 });
  try {
    const settings = parseSettings(settingsPath);
    const result = update(settings);
    replaceFileAtomicSync(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
    return result;
  } finally {
    await release();
  }
}
