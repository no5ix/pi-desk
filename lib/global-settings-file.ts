import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { replaceFileAtomicSync } from "./atomic-file.ts";
import { isRecord } from "./is-record.ts";
import { errorMessage } from "./errors.ts";
import { readPiDeskConfigSync, syncPiSettingsProjectionSync, updatePiDeskConfigSync } from "./pi-desk-config/store.ts";

// Locked read-modify-write of Pi's native settings projection. Pi-desk owns
// the editable defaultTools and codemode values in pi-desk-conf.json; the native
// file remains available to Pi's SettingsManager and keeps unrelated Pi metadata.

export function getGlobalSettingsPath(agentDir = getAgentDir()): string {
  return join(agentDir, "settings.json");
}

function parseSettings(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  // As pi's SettingsManager reads it: an empty file is no settings, and a
  // byte-order mark (Notepad, Windows PowerShell 5.1's UTF-8) is not JSON.
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // The path is in the message, because the parser's text alone does not
    // say which file is broken. The error stays a `SyntaxError`, and the file
    // stays where it is: pi reads and writes the same file, and it refuses
    // every write until the user repairs it by hand.
    const reason = errorMessage(error);
    throw new SyntaxError(`${path}: ${reason}`);
  }
  if (!isRecord(parsed)) throw new Error("Invalid settings.json: expected an object");
  return parsed;
}

/** The raw `defaultTools` entries, `+name` / `-name` modifiers included; undefined when unset. */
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

/** Read the settings under the lock; a missing file reads as `{}` without being created. */
export async function readGlobalSettings<T>(
  settingsPath: string,
  read: (settings: Record<string, unknown>) => T,
): Promise<T> {
  if (settingsPath !== getGlobalSettingsPath()) {
    if (!existsSync(settingsPath)) return read({});
    const release = await lockfile.lock(settingsPath, { realpath: false, retries: 10 });
    try { return read(parseSettings(settingsPath)); }
    finally { await release(); }
  }
  const pi = readPiDeskConfigSync().pi ?? {};
  const applyCanonical = (settings: Record<string, unknown>) => {
    for (const key of ["defaultTools", "codemode"] as const) {
      if (!Object.prototype.hasOwnProperty.call(pi, key)) continue;
      if (pi[key] === null) delete settings[key];
      else settings[key] = pi[key];
    }
    return read(settings);
  };
  if (!existsSync(settingsPath)) return applyCanonical({});
  const release = await lockfile.lock(settingsPath, { realpath: false, retries: 10 });
  try { return applyCanonical(parseSettings(settingsPath)); }
  finally { await release(); }
}

/**
 * Change the settings under the lock and write them back with mode 0600. `update`
 * mutates the object it is given; a file that does not parse is left untouched.
 */
export async function updateGlobalSettings<T>(
  settingsPath: string,
  update: (settings: Record<string, unknown>) => T,
): Promise<T> {
  const canonical = settingsPath === getGlobalSettingsPath();
  const canonicalPi = canonical ? readPiDeskConfigSync().pi ?? {} : {};
  mkdirSync(dirname(settingsPath), { recursive: true });
  try {
    writeFileSync(settingsPath, "{}", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const release = await lockfile.lock(settingsPath, { realpath: false, retries: 10 });
  let result: T;
  let canonicalValues: { defaultTools: unknown; codemode: unknown } = { defaultTools: null, codemode: null };
  try {
    const settings = parseSettings(settingsPath);
    // Pi-desk is canonical; project only its owned keys into the Pi-native file.
    if (canonical) {
      for (const key of ["defaultTools", "codemode"] as const) {
        if (!Object.prototype.hasOwnProperty.call(canonicalPi, key)) continue;
        if (canonicalPi[key] === null) delete settings[key];
        else settings[key] = canonicalPi[key];
      }
    }
    result = update(settings);
    canonicalValues = {
      defaultTools: settings.defaultTools ?? null,
      codemode: settings.codemode ?? null,
    };
    replaceFileAtomicSync(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
  } finally {
    await release();
  }
  if (canonical) {
    updatePiDeskConfigSync((config) => {
      config.pi = { ...config.pi, ...canonicalValues };
    });
    // The preceding read-modify-write first preserves the rest of settings.json;
    // this final read projects the newly canonical values back to Pi.
    syncPiSettingsProjectionSync(readPiDeskConfigSync());
  }
  return result;
}
