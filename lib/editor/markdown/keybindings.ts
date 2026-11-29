/**
 * Chords to editor keybindings.
 *
 * The command list spells its shortcuts the way a reader reads them
 * (`"cmd+shift+7"`), because the same string is what a tooltip shows and what a
 * test asserts. The editor wants numbers: modifier constants bitwise-ored with a
 * key code. This file is that translation, and it is deliberately visible: an
 * unknown chord yields `null` and the command is registered without that key, so
 * a typo cannot silently bind a command to the wrong key.
 */

/** The pieces of the editor's keybinding API this file uses. */
export interface KeybindingApi {
  KeyMod: { CtrlCmd: number; Shift: number; Alt: number; WinCtrl: number };
  /**
   * The editor's key codes. A real enum is bidirectional (`KeyCode.Enter === 3`
   * and `KeyCode[3] === "Enter"`), so the index signature accepts both kinds and
   * the lookup checks the type it got.
   */
  KeyCode: Record<string, number | string>;
}

const MODIFIER_NAMES: Record<string, keyof KeybindingApi["KeyMod"]> = {
  cmd: "CtrlCmd",
  command: "CtrlCmd",
  meta: "CtrlCmd",
  super: "CtrlCmd",
  win: "WinCtrl",
  ctrl: "WinCtrl",
  control: "WinCtrl",
  shift: "Shift",
  alt: "Alt",
  option: "Alt",
};

/** The editor's enum name for a chord's key. */
export function keyCodeName(key: string): string {
  if (/^[a-z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  if (/^f([1-9]|1[0-2])$/.test(key)) return key.toUpperCase();
  return KEY_NAMES[key] ?? key;
}

const KEY_NAMES: Record<string, string> = {
  enter: "Enter",
  tab: "Tab",
  space: "Space",
  backspace: "Backspace",
  delete: "Delete",
  escape: "Escape",
  "[": "BracketLeft",
  "]": "BracketRight",
  "`": "Backquote",
  "-": "Minus",
  "=": "Equal",
  "\\": "Backslash",
  "/": "Slash",
  ";": "Semicolon",
  "'": "Quote",
  ",": "Comma",
  ".": "Period",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
};

/** `"cmd+shift+7"` -> the editor's keybinding number, or null when a part is unknown. */
export function chordToKeybinding(api: KeybindingApi, chord: string): number | null {
  const parts = chord.toLowerCase().split("+").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const code = api.KeyCode[keyCodeName(parts[parts.length - 1]!)];
  if (typeof code !== "number") return null;
  let value = code;
  for (const modifier of parts.slice(0, -1)) {
    const name = MODIFIER_NAMES[modifier];
    if (!name) return null;
    const bit = api.KeyMod[name];
    if (typeof bit !== "number") return null;
    value |= bit;
  }
  return value;
}

/**
 * Every chord of a command, resolved. A chord the editor has no code for is
 * reported, so the registration never guesses: the command keeps its other keys
 * and the caller can say which chord was dropped.
 */
export function chordsToKeybindings(
  api: KeybindingApi,
  chords: readonly string[],
): { keybindings: number[]; unknown: string[] } {
  const keybindings: number[] = [];
  const unknown: string[] = [];
  for (const chord of chords) {
    const value = chordToKeybinding(api, chord);
    if (value === null) unknown.push(chord);
    else keybindings.push(value);
  }
  return { keybindings, unknown };
}

/**
 * The chords a command list registers, as text: the toolbar's tooltips and the
 * command palette's rows spell the shortcut the same way the command list does.
 */
export function chordLabel(chord: string, isMac = false): string {
  const parts = chord.toLowerCase().split("+").map((part) => {
    if (part === "cmd") return isMac ? "⌘" : "Ctrl";
    if (part === "shift") return isMac ? "⇧" : "Shift";
    if (part === "alt") return isMac ? "⌥" : "Alt";
    if (part === "enter") return isMac ? "↵" : "Enter";
    if (part === "tab") return isMac ? "⇥" : "Tab";
    return part.toUpperCase();
  });
  return isMac ? parts.join("") : parts.join("+");
}
