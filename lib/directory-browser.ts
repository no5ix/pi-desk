import { mkdir, readdir, realpath, stat } from "fs/promises";
import { userHome } from "./user-home.ts";
import path from "path";

export interface BrowsableDirectory {
  name: string;
  path: string;
  /**
   * Last change of the folder in ms, for a browser that can order by date like
   * a native one. Absent when the folder could not be stat'ed, and for drives.
   */
  mtime?: number;
}

export interface BrowsableFile {
  name: string;
  path: string;
  /** Size in bytes; absent when the file could not be stat'ed. */
  size?: number;
  /** Last change in ms, so the file list can order by date like a native one. */
  mtime?: number;
}

export function shouldShowWindowsDrivePicker(
  directory?: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" && !directory;
}

export function getBrowseStartDirectory(directory?: string): string {
  return directory || userHome();
}

export function getWindowsDriveCandidates(): BrowsableDirectory[] {
  return "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((letter) => ({
    name: `${letter}:`,
    path: `${letter}:\\`,
  }));
}

export async function listWindowsDrives(): Promise<BrowsableDirectory[]> {
  const candidates = await Promise.all(getWindowsDriveCandidates().map(async (drive) => {
    try {
      const driveStat = await stat(drive.path);
      return driveStat.isDirectory() ? drive : null;
    } catch {
      return null;
    }
  }));

  return candidates.filter((drive): drive is BrowsableDirectory => drive !== null);
}

export function normalizeDirectory(directory: string): string {
  if (directory === "~") return userHome();
  if (directory.startsWith("~/")) return path.resolve(userHome(), directory.slice(2));
  return path.resolve(directory);
}

export function getParentDirectory(directory: string): string | null {
  const pathApi = /^[a-zA-Z]:[\\/]/.test(directory) || directory.startsWith("\\\\")
    ? path.win32
    : path.posix;
  const normalized = pathApi.normalize(directory);
  const parent = pathApi.dirname(normalized);
  return parent === normalized ? null : parent;
}

export async function resolveDirectory(directory: string): Promise<string> {
  return realpath(normalizeDirectory(directory));
}

export function isValidDirectoryName(name: string): boolean {
  return Boolean(name) && name !== "." && name !== ".." && !/[\\/\0]/.test(name);
}

export async function createDirectory(parentDirectory: string, name: string): Promise<string> {
  const directoryName = name.trim();
  if (!isValidDirectoryName(directoryName)) {
    throw new Error("Directory name must be a single folder name");
  }

  const resolvedParent = await resolveDirectory(parentDirectory);
  const parentStat = await stat(resolvedParent);
  if (!parentStat.isDirectory()) throw new Error("Parent path is not a directory");

  const createdPath = path.join(resolvedParent, directoryName);
  await mkdir(createdPath);
  return realpath(createdPath);
}

export async function listDirectories(directory: string): Promise<BrowsableDirectory[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  // Ignore broken, unreadable, or non-directory symlinks.
  const candidates = await Promise.all(entries.map(async (entry): Promise<BrowsableDirectory | null> => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return { name: entry.name, path: entryPath, mtime: await modifiedTime(entryPath) };
    }
    if (!entry.isSymbolicLink()) return null;

    try {
      const realEntryPath = await realpath(entryPath);
      const entryStat = await stat(realEntryPath);
      if (!entryStat.isDirectory()) return null;
      return { name: entry.name, path: entryPath, mtime: entryStat.mtimeMs };
    } catch {
      return null;
    }
  }));

  return candidates
    .filter((entry): entry is BrowsableDirectory => entry !== null)
    .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * The files (not folders) of one directory, for the app's own file window — the
 * browser's "Open File…", whose answer is a path on this computer. Symlinks that
 * resolve to a plain file are included, as in `listDirectories`; anything else
 * (broken links, sockets, folders) is skipped.
 */
export async function listFiles(directory: string): Promise<BrowsableFile[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const candidates = await Promise.all(entries.map(async (entry): Promise<BrowsableFile | null> => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isFile()) {
      return {
        name: entry.name,
        path: entryPath,
        size: await fileSize(entryPath),
        mtime: await modifiedTime(entryPath),
      };
    }
    if (!entry.isSymbolicLink()) return null;
    try {
      const entryStat = await stat(await realpath(entryPath));
      if (!entryStat.isFile()) return null;
      return { name: entry.name, path: entryPath, size: entryStat.size, mtime: entryStat.mtimeMs };
    } catch {
      return null;
    }
  }));

  return candidates
    .filter((entry): entry is BrowsableFile => entry !== null)
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** One file's size, or nothing when the file cannot be stat'ed. */
async function fileSize(entryPath: string): Promise<number | undefined> {
  try {
    return (await stat(entryPath)).size;
  } catch {
    return undefined;
  }
}

/** One folder's mtime, or nothing when the folder cannot be read. */
async function modifiedTime(entryPath: string): Promise<number | undefined> {
  try {
    return (await stat(entryPath)).mtimeMs;
  } catch {
    return undefined;
  }
}
/** True for EACCES/EPERM — a read/write denial (POSIX modes or macOS TCC). */
export function isPermissionError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    ((error as NodeJS.ErrnoException).code === "EACCES" ||
      (error as NodeJS.ErrnoException).code === "EPERM")
  );
}

/** Actionable, bilingual message for a directory the process may not read. */
export function directoryPermissionMessage(directory: string): string {
  return (
    `No permission to access "${directory}". ` +
    `无法访问 "${directory}":没有权限。请在 macOS「系统设置 → 隐私与安全性」中允许 Pi Agent 访问,或检查文件夹读写权限后重试。`
  );
}
