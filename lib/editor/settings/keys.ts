/**
 * A keybinding, as text and as a number.
 *
 * A reader writes `alt+down`, `ctrl+shift+z`, `mod+k mod+s` (two chords) — the
 * form VS Code's `keybindings.json` uses. Monaco wants one number: modifier bits
 * over a key code, with a second chord in the high half. This file is the
 * translation in both directions, over the key-code table
 * `scripts/generate-monaco-keys.mjs` read out of the installed package, so a key
 * Monaco has, this parser accepts, and a key it does not have is refused with a
 * reason instead of binding to nothing.
 *
 * The modifier words, and why `mod` exists:
 *  - `mod` is Monaco's `CtrlCmd`: **⌘ on macOS, Ctrl on Windows and Linux**. A
 *    shortcut written once means the same gesture on every platform, which is
 *    what a reader means by "Ctrl+S" when they are on a Mac.
 *  - `ctrl` is the literal Control key on every platform (Monaco's `WinCtrl`),
 *    the key VS Code calls `ctrl` on Windows/Linux and `macCtrl` on macOS.
 *  - `shift`, `alt` (`option`) are what they say.
 *
 * Why this is not the Markdown layer's chord module
 * (`lib/editor/markdown/keybindings.ts`): that one resolves names against a
 * `KeyMod`/`KeyCode` object it is *handed*, because the Markdown commands are
 * registered per editor and its tests pass a fake enum. This one needs the whole
 * table in both directions — a shortcuts page lists what a binding means, not
 * only what a binding was written as — and the installed table is the source.
 */

import { KEYCODE_BY_NAME, KEYCODE_USER_LABEL, KEYMOD_BITS, MONACO_DEFAULT_KEYBINDINGS } from "./monaco-generated.ts";

/** The platforms a keybinding is described for. */
export type KeyboardPlatform = "mac" | "windows" | "linux";

/** The modifier words a reader can type, mapped to Monaco's modifier name. */
export const MODIFIER_WORDS: Record<string, keyof typeof KEYMOD_BITS> = {
  mod: "CtrlCmd",
  cmd: "CtrlCmd",
  command: "CtrlCmd",
  meta: "CtrlCmd",
  super: "CtrlCmd",
  win: "WinCtrl",
  windows: "WinCtrl",
  ctrl: "WinCtrl",
  control: "WinCtrl",
  macctrl: "WinCtrl",
  shift: "Shift",
  alt: "Alt",
  option: "Alt",
  opt: "Alt",
};

/** The words a keybinding number's modifiers are written with, in display order. */
const MOD_ORDER: (keyof typeof KEYMOD_BITS)[] = ["CtrlCmd", "WinCtrl", "Shift", "Alt"];
const MOD_WORD: Record<keyof typeof KEYMOD_BITS, string> = {
  CtrlCmd: "mod",
  Shift: "shift",
  Alt: "alt",
  WinCtrl: "ctrl",
};

/** The words a key is written with, lowercased, from the generated table. */
const keyCodeToWord = new Map<number, string>();
const wordToKeyCode = new Map<string, number>();
for (const [code, label] of Object.entries(KEYCODE_USER_LABEL)) {
  const number = Number(code);
  keyCodeToWord.set(number, String(label).toLowerCase());
  wordToKeyCode.set(String(label).toLowerCase(), number);
}
for (const [name, code] of Object.entries(KEYCODE_BY_NAME)) {
  wordToKeyCode.set(name.toLowerCase(), code);
}
// The words a reader reaches for, where the generated table's own spelling differs.
const KEY_ALIASES: Record<string, string> = {
  up: "uparrow",
  down: "downarrow",
  left: "leftarrow",
  right: "rightarrow",
  del: "delete",
  ins: "insert",
  return: "enter",
  esc: "escape",
  pgup: "pageup",
  pgdn: "pagedown",
  pageup: "pageup",
  pagedown: "pagedown",
  spacebar: "space",
  numpad0: "numpad0",
  plus: "equal",
  minus: "minus",
  comma: ",",
  period: ".",
  semicolon: ";",
  quote: "'",
  backquote: "`",
  backslash: "\\",
  slash: "/",
  capslock: "capslock",
};
for (const [alias, target] of Object.entries(KEY_ALIASES)) {
  const code = wordToKeyCode.get(target);
  if (code !== undefined && !wordToKeyCode.has(alias)) wordToKeyCode.set(alias, code);
}

/** One chord, parsed. */
export interface ParsedChord {
  /** The keybinding number Monaco registers. */
  keybinding: number;
  /** The canonical text of this chord: `mod+shift+z`. */
  chord: string;
  /** The modifier words, canonical order. */
  modifiers: string[];
  /** The key's word. */
  key: string;
}

export interface ParseResult {
  chords: ParsedChord[];
  /** The whole keybinding as canonical text (`mod+k mod+s`). */
  chord: string;
  error: string | null;
}

/** One chord: `mod+shift+z`, `enter`, `[`. */
function parseOneChord(text: string): { chord: ParsedChord; error: string | null } {
  const parts = text.toLowerCase().split("+").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return { chord: null as never, error: "empty" };
  const keyWord = parts[parts.length - 1]!;
  const modifierNames = parts.slice(0, -1);
  let keybinding: number | undefined;
  for (const word of modifierNames) {
    const modifier = MODIFIER_WORDS[word];
    if (!modifier) return { chord: null as never, error: `unknown modifier "${word}"` };
    keybinding = (keybinding ?? 0) | KEYMOD_BITS[modifier];
  }
  const code = wordToKeyCode.get(keyWord) ?? wordToKeyCode.get(KEY_ALIASES[keyWord] ?? "");
  if (code === undefined) return { chord: null as never, error: `unknown key "${keyWord}"` };
  const value = (keybinding ?? 0) | code;
  // The canonical word is Monaco's own user-settings label (`Down`, `PageUp`,
  // `Enter`), lowercased: the same word the decoder prints, so `parse → number →
  // words` is a round trip and one key has one spelling in the record. A reader
  // typing `pgdn` or `down` gets the word the JSON and the labels use, and a
  // conflict check sees two chords as the same chord.
  const canonical = String(KEYCODE_USER_LABEL[code] ?? keyWord).toLowerCase();
  const modifiers = MOD_ORDER.map((name) => (value & KEYMOD_BITS[name] ? MOD_WORD[name] : null)).filter((word): word is string => word !== null);
  return {
    chord: {
      keybinding: value >>> 0,
      chord: [...modifiers, canonical].join("+"),
      modifiers,
      key: canonical,
    },
    error: null,
  };
}

/**
 * A whole keybinding string: one chord, or two separated by a space (a chord
 * sequence, `mod+k mod+s`). `error` names what a reader has to fix.
 */
export function parseKeybinding(text: string): ParseResult {
  const trimmed = (text ?? "").trim().toLowerCase();
  if (!trimmed) return { chords: [], chord: "", error: "empty" };
  const chords: ParsedChord[] = [];
  for (const piece of trimmed.split(/\s+/)) {
    const parsed = parseOneChord(piece);
    if (parsed.error) return { chords: [], chord: "", error: parsed.error };
    chords.push(parsed.chord);
    if (chords.length === 2) break;
  }
  return { chords, chord: chords.map((c) => c.chord).join(" "), error: null };
}

/** The number a keybinding string stands for, or null. */
export function keybindingOf(text: string): number | null {
  const parsed = parseKeybinding(text);
  if (parsed.error || parsed.chords.length === 0) return null;
  // A keybinding number carries at most two chords; the second lives in the high half.
  const first = parsed.chords[0]!.keybinding & 0xffff;
  const second = parsed.chords.length > 1 ? (parsed.chords[1]!.keybinding & 0xffff) << 16 : 0;
  return (first | second) >>> 0;
}

/** The words of one 16-bit chord half. */
function chordWords(chordHalf: number): { chord: string; modifiers: string[]; key: string } | null {
  if (chordHalf === 0) return null;
  const keyCode = chordHalf & 0xff;
  const code = KEYCODE_USER_LABEL[keyCode];
  if (!code) return null;
  const key = String(code).toLowerCase();
  const modifiers = MOD_ORDER.map((name) => (chordHalf & KEYMOD_BITS[name] ? MOD_WORD[name] : null)).filter((word): word is string => word !== null);
  return { chord: [...modifiers, key].join("+"), modifiers, key };
}

/**
 * The canonical text of a keybinding number. `null` for a key code this Monaco
 * has no word for, which is the honest answer the page shows as "unassigned".
 */
export function chordOf(keybinding: number | null | undefined): string | null {
  if (!keybinding) return null;
  const first = chordWords(keybinding & 0xffff);
  if (!first) return null;
  const second = chordWords((keybinding >>> 16) & 0xffff);
  return second ? `${first.chord} ${second.chord}` : first.chord;
}

/** The macOS glyphs of a key, so `down` reads `↓`. */
const MAC_KEY_GLYPHS: Record<string, string> = {
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  enter: "↵",
  tab: "⇥",
  escape: "⎋",
  backspace: "⌫",
  delete: "⌦",
  space: "Space",
  pageup: "⇞",
  pagedown: "⇟",
  home: "↖",
  end: "↘",
};

/** The words a key is spelled with in a label, where capitalising is not enough. */
const KEY_DISPLAY_NAMES: Record<string, string> = {
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  pageup: "PageUp",
  pagedown: "PageDown",
  capslock: "Caps Lock",
  printscroll: "PrintScrollLock",
  space: "Space",
  enter: "Enter",
  escape: "Escape",
  backspace: "Backspace",
  delete: "Delete",
  insert: "Insert",
  tab: "Tab",
};

const MOD_GLYPHS: Record<KeyboardPlatform, Record<keyof typeof KEYMOD_BITS, string | null>> = {
  // Apple's own order and glyphs: ⌃⌥⇧⌘, no separator.
  mac: { WinCtrl: "⌃", Alt: "⌥", Shift: "⇧", CtrlCmd: "⌘" },
  windows: { CtrlCmd: "Ctrl", WinCtrl: "Win", Shift: "Shift", Alt: "Alt" },
  linux: { CtrlCmd: "Ctrl", WinCtrl: "Super", Shift: "Shift", Alt: "Alt" },
};

const MOD_DISPLAY_ORDER: Record<KeyboardPlatform, (keyof typeof KEYMOD_BITS)[]> = {
  mac: ["WinCtrl", "Alt", "Shift", "CtrlCmd"],
  windows: ["CtrlCmd", "WinCtrl", "Alt", "Shift"],
  linux: ["CtrlCmd", "WinCtrl", "Alt", "Shift"],
};

/**
 * A keybinding as a person reads it: `⌥↓` on macOS, `Alt+Down` elsewhere.
 * `null` when the number names no key this Monaco knows.
 */
export function keybindingLabel(keybinding: number | null | undefined, platform: KeyboardPlatform): string | null {
  const chord = chordOf(keybinding);
  if (!chord) return null;
  const parts = chord.split(" ").map((piece) => labelOfChord(piece, platform));
  return platform === "mac" ? parts.join(" ") : parts.join(" ");
}

function labelOfChord(chord: string, platform: KeyboardPlatform): string {
  const parts = chord.split("+");
  const key = parts[parts.length - 1]!;
  const modifiers = parts.slice(0, -1);
  const words: Record<string, string> = {};
  for (const modifier of modifiers) {
    const name = Object.keys(MOD_WORD).find((candidate) => MOD_WORD[candidate as keyof typeof KEYMOD_BITS] === modifier) as keyof typeof KEYMOD_BITS | undefined;
    if (name) words[name] = MOD_GLYPHS[platform][name]!;
  }
  const ordered = MOD_DISPLAY_ORDER[platform].map((name) => words[name]).filter(Boolean);
  const keyLabel = platform === "mac"
    ? (MAC_KEY_GLYPHS[key] ?? (key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1)))
    : (KEY_DISPLAY_NAMES[key] ?? (key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1)));
  return platform === "mac" ? [...ordered, keyLabel].join("") : [...ordered, keyLabel].join("+");
}

/** The platform this browser is on, in the words this file uses. */
export function currentPlatform(): KeyboardPlatform {
  if (typeof navigator === "undefined") return "windows";
  const platform = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
  if (/mac|iphone|ipad|ipod/.test(platform)) return "mac";
  if (/linux|android/.test(platform)) return "linux";
  return "windows";
}

/**
 * The keybindings the installed Monaco ships, as text. The shortcuts page needs
 * them to show a command's default, to offer "reset to default", and to name a
 * conflict with the editor's own keys — none of which the public API reports.
 */
export const MONACO_DEFAULT_CHORDS: ReadonlyMap<string, { chord: string; when: string | null; keybinding: number }[]> = (() => {
  const byCommand = new Map<string, { chord: string; when: string | null; keybinding: number }[]>();
  for (const entry of MONACO_DEFAULT_KEYBINDINGS) {
    const list = byCommand.get(entry.command) ?? [];
    if (!list.some((existing) => existing.chord === entry.chord)) {
      list.push({ chord: entry.chord, when: entry.when, keybinding: entry.keybinding });
    }
    byCommand.set(entry.command, list);
  }
  return byCommand;
})();

/** Every key code name this Monaco has, for a suggestion list. */
export const KNOWN_KEY_WORDS: readonly string[] = [...wordToKeyCode.keys()].sort();
