import { statSync } from "node:fs";

/**
 * Whether a persisted session's original working directory can host a Pi runtime.
 * A missing cwd does not make the session transcript unavailable; it only means
 * that a runtime must not be started against that path.
 *
 * Sessions without a cwd retain the SDK's legacy/default-cwd behavior.
 */
export function isSessionCwdAvailable(
  cwd: string | null | undefined,
  isDirectory: (path: string) => boolean = (path) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
): boolean {
  if (typeof cwd !== "string" || cwd.trim().length === 0) return true;
  return isDirectory(cwd);
}
