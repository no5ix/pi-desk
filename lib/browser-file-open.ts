/**
 * Opening a file the **browser** picked, on every device the app runs on.
 *
 * **No longer the web's "Open File…" answer.** That row now opens the app's own
 * file window (`DirectoryPicker` `mode="file"`), which reads the server's disk and
 * answers with a path, so the tab is a normal file tab. This module's device-sheet
 * flow (bytes, a name, and a handle where the browser gives one) remains for the
 * shapes that still hand a document over without a path.
 *
 * The desktop shell asks the operating system for a path and hands it to the server,
 * which reads the file itself. A browser has no path to hand: it gets bytes, and the
 * name of the file they came from. Two mechanisms cover the devices, and the app uses
 * the better one wherever it exists:
 *
 * - **File System Access API** (`window.showOpenFilePicker`: Chrome, Edge, Arc, Brave,
 *   Android Chrome): the operating system's file sheet, and a `FileSystemFileHandle`
 *   that reads and writes the very file the user chose. A tab opened this way can be
 *   edited and saved back to the same place, without the panel being asked twice.
 * - **`<input type="file">`** (Safari, Firefox, iPhone, iPad, Android Firefox): the
 *   device's own document picker — on iOS and iPadOS that is the Files app, on Android
 *   the system's file sheet. The page receives a `File`: bytes and a name, with no way
 *   back to the original, so saving such a tab writes a copy out.
 *
 * What no browser gives is the file's **path**. A handle names its file and never its
 * folder, and a picked `File` reports a name only. So a browser-opened tab shows the
 * name and says so where a desktop tab shows a path, and nothing here invents a path
 * the app could not open, read, or write.
 *
 * Handles live in memory, keyed by tab id: they are not serializable, so a reload drops
 * them and the file has to be picked again. That is the browser's rule, not a choice
 * made here.
 */

/** The slice of the picker this module uses. `Window` declares it unevenly. */
interface WindowWithOpenPicker extends Window {
  showOpenFilePicker?: (options?: {
    multiple?: boolean;
    excludeAcceptAllOption?: boolean;
    types?: { description?: string; accept?: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle[]>;
}

/** A file chosen through the File System Access API: bytes and a way back to them. */
export interface BrowserPickedFile {
  file: File;
  /** The way back: read and write the same file again. Absent for `<input>` picks. */
  handle: FileSystemFileHandle | null;
}

/** A file the browser can hand over, in the words the app shows. */
export type BrowserOpenFailure = "too-large" | "binary" | "unsupported" | "unreadable";

/** The size a browser-opened document may reach: the write cap, in bytes. */
export const MAX_BROWSER_OPEN_BYTES = 2 * 1024 * 1024;

/** True where the OS file sheet is reachable from the page. */
export function supportsNativeOpenDialog(): boolean {
  return typeof window !== "undefined"
    && typeof (window as WindowWithOpenPicker).showOpenFilePicker === "function";
}

/** The user cancelled (a dismissed sheet is an `AbortError`), not an error. */
export function isOpenCancel(error: unknown): boolean {
  return error instanceof DOMException
    && (error.name === "AbortError" || error.name === "NotAllowedError");
}

/**
 * The OS file sheet, where the browser has one. Resolves with the picked file, or
 * null when the user dismissed it.
 */
export async function pickFileWithNativeDialog(): Promise<BrowserPickedFile | null> {
  const picker = typeof window === "undefined"
    ? undefined
    : (window as WindowWithOpenPicker).showOpenFilePicker;
  if (!picker) return null;
  const handles = await picker.call(window, { multiple: false, excludeAcceptAllOption: false });
  const handle = handles[0];
  if (!handle) return null;
  const file = await handle.getFile();
  return { file, handle };
}

/**
 * The device's own picker, through `<input type="file">`.
 *
 * Every browser on every phone has this, and it is the only one they have: iOS and
 * iPadOS answer with the Files app sheet, Android with its file sheet. A field added
 * to the page is the standard way in, and the field is taken out again as soon as the
 * answer arrives.
 *
 * A dismissed sheet cannot always be told from a sheet still open — the `cancel`
 * event is recent, and not every browser fires it — so the promise is simply left
 * unsettled in that case. Nothing is opened, nothing is reported, and the next tap on
 * the row builds a fresh field.
 */
export function pickFileWithInputField(options: { accept?: string } = {}): Promise<BrowserPickedFile | null> {
  if (typeof document === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = false;
    input.accept = options.accept ?? "";
    input.style.display = "none";
    const settle = (value: BrowserPickedFile | null) => {
      input.removeEventListener("change", onChange);
      input.removeEventListener("cancel", onCancel);
      input.remove();
      resolve(value);
    };
    const onChange = () => {
      const file = input.files?.[0];
      settle(file ? { file, handle: null } : null);
    };
    const onCancel = () => settle(null);
    input.addEventListener("change", onChange, { once: true });
    input.addEventListener("cancel", onCancel, { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

/**
 * Ask the device for a file: the OS sheet where the browser has one, the standard
 * field everywhere else. Null means the user backed out, which is not an error.
 */
export async function pickBrowserFile(): Promise<BrowserPickedFile | null> {
  if (supportsNativeOpenDialog()) {
    try {
      return await pickFileWithNativeDialog();
    } catch (error) {
      // The sheet exists and refused (a gesture the browser does not consider
      // transient, a permission denied): the field is the same ask by another road,
      // so fall through to it before saying anything.
      if (!isOpenCancel(error)) throw error;
      return null;
    }
  }
  return pickFileWithInputField();
}

/**
 * The bytes of a picked file, as text, inside the size a save can write back.
 *
 * A picked file is not text, and not small: a 40 MB log and a PNG answer with bytes
 * that would be shown as noise and refused by every write. The caller gets the reason
 * in a code and turns it into a sentence.
 */
export async function readBrowserFileAsText(
  file: File,
): Promise<{ text: string } | { failure: BrowserOpenFailure }> {
  if (file.size > MAX_BROWSER_OPEN_BYTES) return { failure: "too-large" };
  let text: string;
  try {
    text = await file.text();
  } catch {
    // A picked file can be moved or revoked between the sheet and the read.
    return { failure: "unreadable" };
  }
  if (text.includes("\u0000")) return { failure: "binary" };
  return { text };
}

/** The name a picked file carries, for a tab label and a download. */
export function pickedFileName(file: File): string {
  return file.name?.trim() || "untitled.txt";
}
