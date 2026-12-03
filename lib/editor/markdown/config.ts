/**
 * The Markdown editor's settings.
 *
 * The upstream extension keeps these in VS Code's settings; this app has one
 * preference store (`lib/app-prefs.ts`, localStorage in the web UI and in the
 * desktop WebView), so the whole feature set lives in one JSON record under one
 * key. Defaults are the upstream defaults, so a reader who never opens the
 * switches sees the behaviour they know.
 *
 * The store is read per command, not cached at module scope, so a change in
 * Settings takes effect in the next keystroke without a reload.
 */

import { APP_PREF_KEYS, getPrefJson, setPrefJson } from "../../app-prefs.ts";
import type { MarkdownDocument } from "./document.ts";

/** How the next ordered list item is numbered. `one` writes `1.` for every item. */
export type OrderedListMarkerMode = "ordered" | "one";

/** What a list-toggle command cycles through, in order. */
export const LIST_TOGGLE_MARKER_CHOICES = ["-", "*", "+", "1.", "1)"] as const;
export type ListToggleMarker = (typeof LIST_TOGGLE_MARKER_CHOICES)[number];

export const TOC_SLUGIFY_MODES = ["github", "gitlab", "gitea", "vscode"] as const;
export type TocSlugifyMode = (typeof TOC_SLUGIFY_MODES)[number];

export interface MarkdownEditingSettings {
  /** The whole feature: keys, the toolbar's commands, the list-aware Tab. */
  enabled: boolean;
  /** Enter continues a list, a task list, a block quote, and ends an empty item. */
  listContinuation: boolean;
  /**
   * The same rule, asked of a **phone** (a touch device, `pointer: coarse`) alone.
   * Off by default: a thumb hitting Enter in the middle of a list item gets a
   * newline, not a marker it did not ask for, and every precise-pointer device
   * (desktop, laptop, a desktop browser window on a tablet-sized screen) keeps the
   * VS Code behaviour the reader expects. The list's other keys — Tab, Shift+Enter,
   * Cmd+Enter, Backspace — keep working on a phone either way.
   */
  phoneListContinuation: boolean;
  /** Renumber the ordered items below the caret after Enter, Tab, and a line move. */
  autoRenumber: boolean;
  /** `ordered` numbers the next item after the previous; `one` always writes `1.`. */
  orderedListMarker: OrderedListMarkerMode;
  /** `adaptive` indents a list item to its sibling's text column; `tabSize` uses the editor's tab. */
  listIndentationSize: "adaptive" | "tabSize";
  /** The markers the list-toggle command cycles through. */
  listToggleMarkers: ListToggleMarker[];
  /** The wrap a bold command puts around a selection. */
  boldIndicator: string;
  /** The wrap an italic command puts around a selection. */
  italicIndicator: string;
  /** Heading levels the table of contents lists, as a closed range. */
  tocLevels: [number, number];
  /** The bullet the table of contents writes. */
  tocMarker: "-" | "*" | "+";
  /** Number the table of contents' rows (`1.`) instead of bullets. */
  tocOrderedList: boolean;
  /** Write plain rows, without the `#anchor` links. */
  tocPlaintext: boolean;
  /** The anchor style: whose heading ids the generated links match. */
  tocSlugifyMode: TocSlugifyMode;
  /** Refresh an existing table of contents when the file saves. */
  tocUpdateOnSave: boolean;
  /** The command that aligns a table's columns, and the formatter on save. */
  tableFormatterEnabled: boolean;
  /** Pack the delimiter row (`|---|---|`) instead of padding it (`| --- | --- |`). */
  tableDelimiterRowNoPadding: boolean;
  /** The Markdown commands' keyboard shortcuts. */
  shortcutsEnabled: boolean;
  /** Paste over a selection: a lone URL on the clipboard becomes a Markdown link. */
  pasteAsLink: boolean;
}

export const MARKDOWN_DEFAULT_SETTINGS: MarkdownEditingSettings = {
  enabled: true,
  listContinuation: true,
  phoneListContinuation: false,
  autoRenumber: true,
  orderedListMarker: "ordered",
  listIndentationSize: "adaptive",
  listToggleMarkers: ["-", "*", "+", "1.", "1)"],
  boldIndicator: "**",
  italicIndicator: "*",
  tocLevels: [1, 6],
  tocMarker: "-",
  tocOrderedList: false,
  tocPlaintext: false,
  tocSlugifyMode: "github",
  tocUpdateOnSave: false,
  tableFormatterEnabled: true,
  tableDelimiterRowNoPadding: false,
  shortcutsEnabled: true,
  pasteAsLink: true,
};

/**
 * A window event dispatched after the settings are written. The editor listens
 * to it: a keybinding set cannot be re-read on the next keystroke, so a switch
 * the reader flips takes the keys off (or back on) right away. A second tab is
 * covered by the `storage` event, which fires only across tabs.
 */
export const MARKDOWN_SETTINGS_CHANGED = "pi-web:markdown-settings-changed";

/**
 * Merge stored JSON over the defaults, keeping only the keys the app knows and
 * only values of the right shape. A hand-edited record with a broken value must
 * not turn into a command that writes nonsense, so an unusable entry falls back
 * to its default and the rest of the record is kept.
 */
export function mergeMarkdownSettings(raw: unknown): MarkdownEditingSettings {
  const merged: MarkdownEditingSettings = { ...MARKDOWN_DEFAULT_SETTINGS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return merged;
  const source = raw as Record<string, unknown>;
  const flags: (keyof MarkdownEditingSettings)[] = [
    "enabled", "listContinuation", "phoneListContinuation", "autoRenumber", "tocUpdateOnSave",
    "tableFormatterEnabled", "tableDelimiterRowNoPadding", "shortcutsEnabled", "pasteAsLink",
    "tocOrderedList", "tocPlaintext",
  ];
  for (const key of flags) {
    if (typeof source[key] === "boolean") (merged[key] as boolean) = source[key] as boolean;
  }
  if (source.orderedListMarker === "ordered" || source.orderedListMarker === "one") {
    merged.orderedListMarker = source.orderedListMarker;
  }
  if (source.listIndentationSize === "adaptive" || source.listIndentationSize === "tabSize") {
    merged.listIndentationSize = source.listIndentationSize;
  }
  if (source.tocMarker === "-" || source.tocMarker === "*" || source.tocMarker === "+") {
    merged.tocMarker = source.tocMarker;
  }
  if ((TOC_SLUGIFY_MODES as readonly string[]).includes(String(source.tocSlugifyMode))) {
    merged.tocSlugifyMode = source.tocSlugifyMode as TocSlugifyMode;
  }
  if (typeof source.boldIndicator === "string" && /^\S{1,3}$/.test(source.boldIndicator)) {
    merged.boldIndicator = source.boldIndicator;
  }
  if (typeof source.italicIndicator === "string" && /^\S{1,2}$/.test(source.italicIndicator)) {
    merged.italicIndicator = source.italicIndicator;
  }
  if (Array.isArray(source.listToggleMarkers)) {
    const markers = source.listToggleMarkers
      .filter((marker): marker is ListToggleMarker => (LIST_TOGGLE_MARKER_CHOICES as readonly string[]).includes(String(marker)));
    if (markers.length > 0) merged.listToggleMarkers = markers;
  }
  if (Array.isArray(source.tocLevels) && source.tocLevels.length === 2) {
    const [from, to] = source.tocLevels.map((level) => Number(level));
    if (Number.isInteger(from) && Number.isInteger(to) && from >= 1 && to <= 6 && from <= to) {
      merged.tocLevels = [from, to];
    }
  }
  return merged;
}

/** True on a touch device: the finger is the pointer. SSR-safe — no window, no phone. */
export function isPhonePointer(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(pointer: coarse)").matches;
}
/**
 * The Enter of a Markdown buffer, on this device, with these switches:
 *
 *  - `"continuation"` — the list's Enter: Enter writes the next item, and an empty
 *    item ends the list. Every precise pointer gets this, and a phone gets it when
 *    its own switch is on.
 *  - `"insertLine"` — a phone's Enter with its switch off (the default): Enter writes
 *    a line that carries the item's own prefix, exactly the line the desktop's
 *    Shift+Enter writes, and never starts an item the thumb did not ask for. Off an
 *    item the key is the editor's own newline. The list's other keys — Tab, Backspace,
 *    Shift+Enter, Cmd+Enter — keep working on a phone either way.
 *  - `"plain"` — the editor's newline everywhere: the master `listContinuation`
 *    switch is off, and it outranks the phone's switch on every device.
 */
export type EnterMode = "continuation" | "insertLine" | "plain";
export function enterMode(
  settings: MarkdownEditingSettings,
  isPhone: boolean = isPhonePointer(),
): EnterMode {
  if (!settings.listContinuation) return "plain";
  if (!isPhone) return "continuation";
  return settings.phoneListContinuation ? "continuation" : "insertLine";
}
/**
 * The two command ids Enter can run, named here because the switch that chooses
 * between them lives in this file and the wiring that reads it lives in
 * `commands.ts`, which this file must never import.
 */
export const LIST_ENTER_COMMAND = "pi.markdown.list.newline";
export const LIST_ENTER_INSERT_COMMAND = "pi.markdown.list.newlinePhone";
export function loadMarkdownSettings(): MarkdownEditingSettings {
  return mergeMarkdownSettings(getPrefJson(APP_PREF_KEYS.markdownEditing));
}

/** Write the settings; the caller's patch is applied over what is stored. */
export function saveMarkdownSettings(patch: Partial<MarkdownEditingSettings>): MarkdownEditingSettings {
  const next = mergeMarkdownSettings({ ...loadMarkdownSettings(), ...patch });
  setPrefJson(APP_PREF_KEYS.markdownEditing, next);
  try {
    window.dispatchEvent(new Event(MARKDOWN_SETTINGS_CHANGED));
  } catch {
    // A window that refuses its own events has no editor to notify.
  }
  return next;
}

/**
 * The editor's own tab width, read from the document.
 *
 * The reference implementation takes the size from the editor's options; this
 * app's editor has one option set for every file, so the document's own
 * indentation is the honest answer for the file at hand, and the editor's tab
 * size is the fallback.
 */
export function listIndentationSize(
  settings: MarkdownEditingSettings,
  doc: MarkdownDocument,
  editorTabSize: number,
): number {
  if (settings.listIndentationSize === "tabSize") return Math.max(1, editorTabSize);
  const indent = detectIndentUnit(doc);
  return indent ?? Math.max(1, editorTabSize);
}

/**
 * The unit a document indents by: the smallest non-zero indentation step among
 * its list items, so a two-space document indents a nested item by two and a
 * four-space one by four. Null when the document gives no evidence.
 */
export function detectIndentUnit(doc: MarkdownDocument): number | null {
  const indents = new Set<number>();
  for (const line of doc.lines) {
    const match = /^([ \t]+)\S/.exec(line);
    if (!match) continue;
    const width = match[1].replace(/\t/g, "    ").length;
    if (width > 0) indents.add(width);
  }
  if (indents.size === 0) return null;
  return Math.min(...indents);
}
