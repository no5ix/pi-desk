/**
 * Saving a temp file (`Untitled-1`) into a folder the **app's own window** chose.
 *
 * The old flow handed the gesture to the operating system: the desktop shell opened
 * the native save panel and the browser opened `showSaveFilePicker`, so a Save from
 * the editor pushed Finder (or Explorer) in front of the page — a second app's
 * window, with its own keyboard focus, and one whose answer the page only half
 * learns (a browser never reports the folder it picked). The app already owns the
 * window that answers this question: `components/DirectoryPicker` reads the
 * **server's** folders, so its answer is a real path, and the folder it names is
 * granted to the file routes by the same `/api/cwd/validate` probe "Open Folder…"
 * uses. That is the window this flow opens, on every surface, web and desktop.
 *
 * A folder is not a file, so the flow has one more step than the folder window:
 * a name. The name arrives in the app's own small window (a path field and one
 * field for the name, never an OS sheet), and the write is the ordinary editor
 * write — `PUT /api/files/<path>` — so the file lands where the app can read it
 * back. That is the difference that matters to the reader: after the save the tab
 * **is** the file. The shell converts the temp tab into the file's tab, keeping its
 * id, its Monaco document, its caret and its undo stack, and the header gains the
 * path the tab never had before.
 */
import { errorMessage } from "./errors.ts";
import { encodeFilePathForApi } from "./file-paths.ts";
import { UNTITLED_PREFIX, untitledIndexOfTabId } from "./untitled-tab.ts";

/**
 * The extension a new file gets, from the syntax the buffer is read in.
 *
 * A temp file has no path, so its language is the editor's choice
 * (`languageOverride`, defaulting to Markdown). Naming the file is the moment the
 * extension is decided, and it follows that choice: a buffer typing prose saves as
 * `.md`, a buffer switched to TypeScript saves as `.ts`. The default is `.txt`,
 * because a name the app invents must never be a name the reader has to clean up.
 */
const LANGUAGE_EXTENSIONS: Record<string, string> = {
  markdown: "md",
  md: "md",
  plaintext: "txt",
  text: "txt",
  typescript: "ts",
  tsx: "tsx",
  javascript: "js",
  jsx: "jsx",
  json: "json",
  jsonc: "jsonc",
  python: "py",
  shell: "sh",
  bash: "sh",
  powershell: "ps1",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  xml: "xml",
  yaml: "yml",
  yml: "yml",
  toml: "toml",
  ini: "ini",
  rust: "rs",
  go: "go",
  java: "java",
  kotlin: "kt",
  swift: "swift",
  c: "c",
  h: "h",
  cpp: "cpp",
  csharp: "cs",
  ruby: "rb",
  php: "php",
  lua: "lua",
  sql: "sql",
  csv: "csv",
  diff: "diff",
  mermaid: "mmd",
};

export function extensionForLanguage(language: string | null | undefined): string {
  const key = (language ?? "").trim().toLowerCase();
  return LANGUAGE_EXTENSIONS[key] ?? "txt";
}

/**
 * The name the window offers, for a buffer that has never had one.
 *
 * The **tab id** decides the number, never the label: the label is translated
 * (`未命名-1`), and a Chinese page would otherwise offer a name in Chinese letters
 * that the filesystem and the shell handle worse than `untitled-1`.
 */
export function suggestedSaveFileName(tab: {
  id: string;
  label: string;
  languageOverride?: string | null;
}): string {
  const index = untitledIndexOfTabId(tab.id);
  const extension = extensionForLanguage(tab.languageOverride);
  if (index !== null) return `${UNTITLED_PREFIX.toLowerCase()}${index}.${extension}`;
  const stem = nameStemOf(tab.label);
  return `${stem || "untitled-1"}.${extension}`;
}

/** A label's usable stem: its name with the extension and the filesystem's reserved characters gone. */
export function nameStemOf(label: string): string {
  const trimmed = (label ?? "").trim();
  const dot = trimmed.lastIndexOf(".");
  const stem = dot > 0 ? trimmed.slice(0, dot) : trimmed;
  return stem.replace(/[\\/:*?"<>|]+/g, "-").replace(/[. ]+$/, "").trim();
}

/**
 * Is this a name the disk can hold?
 *
 * The check is cheap and refuses the names a filesystem answers "invalid" for, so
 * the window says so in the reader's language and leaves the field open, rather
 * than reporting a server's `ENOENT` for a path that was never buildable. A name
 * may contain path separators only as the folder the window already chose plus the
 * file, so separators are refused: the write lands in the picked folder.
 */
export function isSaveableFileName(name: string): boolean {
  // The Windows rule is checked on the raw input: trimming first would make
  // the trailing-space refusal unreachable.
  if (/[. ]$/.test(name ?? "")) return false;
  const trimmed = (name ?? "").trim();
  if (!trimmed) return false;
  if (trimmed === "." || trimmed === "..") return false;
  if (trimmed.length > 255) return false;
  if (/[\\/:*?"<>|]/.test(trimmed)) return false;
  // Control characters: refused by a loop, not by a regex whose source carries them.
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  // Windows refuses a name that ends in a dot or a space.
  if (/[. ]$/.test(trimmed)) return false;
  return true;
}

/**
 * Does a file already sit at this path?
 *
 * The write route's conflict rule is the editor's: a write that carries no version
 * it read is never refused, because for an open file that is the normal case. For a
 * **new** name that rule would silently replace a file the reader did not mean to
 * touch, so the save asks first and the window shows the answer.
 */
export async function serverFileExists(filePath: string): Promise<boolean> {
  try {
    const response = await fetch(`/api/files/${encodeFilePathForApi(filePath)}?type=meta`);
    return response.ok;
  } catch {
    // An unreadable answer is not a refusal to write; the write itself reports the truth.
    return false;
  }
}

export type SaveWrittenFile =
  | { ok: true; version?: string; mtime?: string }
  | { ok: false; code: string; message: string };

/**
 * Write the buffer to a path on the server's computer, through the editor's own
 * write route (`PUT /api/files/<path>`, allow-listed, size-capped, atomic).
 *
 * `overwrite` is the reader's explicit answer to "a file is already here"; the
 * write carries no base version because this buffer never read the file it is
 * naming, and the route's rule for a version-less write is "the caller knows".
 */
export async function writeBufferToServerFile(
  filePath: string,
  content: string,
  options: { overwrite?: boolean } = {},
): Promise<SaveWrittenFile> {
  const writeId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  try {
    const response = await fetch(`/api/files/${encodeFilePathForApi(filePath)}?type=read`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content,
        allowOverwrite: options.overwrite === true,
        writeId,
      }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      version?: string;
      mtime?: string;
      error?: string;
      code?: string;
    };
    if (!response.ok) {
      return {
        ok: false,
        code: payload.code ?? String(response.status),
        message: payload.error ?? `HTTP ${response.status}`,
      };
    }
    return { ok: true, version: payload.version, mtime: payload.mtime };
  } catch (error) {
    return { ok: false, code: "NETWORK", message: errorMessage(error) };
  }
}
