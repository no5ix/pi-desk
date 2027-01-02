export type TerminalExtraKey =
  | "Escape" | "Home" | "ArrowUp" | "End" | "PageUp"
  | "Tab" | "ArrowLeft" | "ArrowDown" | "ArrowRight" | "PageDown";

export type TerminalModifier = "ctrl" | "alt" | "cmd" | "shift";

export interface TerminalModifiers {
  ctrl: boolean;
  alt: boolean;
  cmd: boolean;
  shift: boolean;
}

export const NO_TERMINAL_MODIFIERS: TerminalModifiers = { ctrl: false, alt: false, cmd: false, shift: false };

export const TERMINAL_EXTRA_KEY_ROWS: readonly (readonly (TerminalExtraKey | TerminalModifier)[])[] = [
  ["Escape", "cmd", "shift", "Home", "ArrowUp", "End", "PageUp"],
  ["Tab", "ctrl", "alt", "ArrowLeft", "ArrowDown", "ArrowRight", "PageDown"],
];

export const TERMINAL_REPEATING_KEYS: ReadonlySet<TerminalExtraKey> = new Set([
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown",
]);

/** The latch keys: a press arms the modifier, the next key takes it and the latch clears. */
export function isTerminalModifier(key: TerminalExtraKey | TerminalModifier): key is TerminalModifier {
  return key === "ctrl" || key === "alt" || key === "cmd" || key === "shift";
}

const CURSOR_FINALS: Partial<Record<TerminalExtraKey, string>> = {
  ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F",
};

const TILDE_CODES: Partial<Record<TerminalExtraKey, number>> = { PageUp: 5, PageDown: 6 };

function modifierParam({ ctrl, alt, cmd, shift }: TerminalModifiers): number {
  // xterm's CSI parameter bits: shift 1, alt 2, ctrl 4; a Mac's Cmd is Meta, which
  // xterm reports as the alt bit (its keyboard protocol has no separate Cmd).
  return 1 + (shift ? 1 : 0) + (alt || cmd ? 2 : 0) + (ctrl ? 4 : 0);
}

function ctrlChar(char: string): string {
  if (/^[a-z]$/i.test(char)) return String.fromCharCode(char.toUpperCase().charCodeAt(0) & 0x1f);
  const code = char.charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code & 0x1f);
  if (char === " ") return "\x00";
  if (char === "/" || char === "-") return "\x1f";
  if (char === "?") return "\x7f";
  return char;
}

// The layout's Shift row, the US keyboard's: the phone's on-screen keyboard gives
// letters by itself, the SHIFT latch is how the symbols above the digits and the
// shifted punctuation get typed at all.
const SHIFTED_CHARACTERS: Record<string, string> = {
  "1": "!", "2": "@", "3": "#", "4": "$", "5": "%", "6": "^", "7": "&", "8": "*", "9": "(", "0": ")",
  "-": "_", "=": "+", "[": "{", "]": "}", "\\": "|", ";": ":", "'": "\"", ",": "<", ".": ">", "/": "?", "`": "~",
};

function shiftChar(char: string): string {
  if (/^[a-z]$/.test(char)) return char.toUpperCase();
  return SHIFTED_CHARACTERS[char] ?? char;
}

export function applyTerminalModifiers(data: string, modifiers: TerminalModifiers): string {
  const { ctrl, alt, cmd, shift } = modifiers;
  if ((!ctrl && !alt && !cmd && !shift) || [...data].length !== 1) return data;
  const char = shift ? shiftChar(data) : data;
  const pressed = ctrl ? ctrlChar(char) : char;
  return alt || cmd ? `\x1b${pressed}` : pressed;
}

export function terminalExtraKeySequence(
  key: TerminalExtraKey,
  modifiers: TerminalModifiers,
  applicationCursorKeys: boolean,
): string {
  const modified = modifiers.ctrl || modifiers.alt || modifiers.cmd || modifiers.shift;
  const final = CURSOR_FINALS[key];
  if (final) {
    if (modified) return `\x1b[1;${modifierParam(modifiers)}${final}`;
    return applicationCursorKeys ? `\x1bO${final}` : `\x1b[${final}`;
  }
  const tilde = TILDE_CODES[key];
  if (tilde) return modified ? `\x1b[${tilde};${modifierParam(modifiers)}~` : `\x1b[${tilde}~`;
  if (key === "Escape") return modifiers.alt || modifiers.cmd ? "\x1b\x1b" : "\x1b";
  if (key === "Tab") {
    if (modifiers.shift) return modifiers.alt || modifiers.cmd ? `\x1b\x1b[Z` : "\x1b[Z";
    return modifiers.alt || modifiers.cmd ? "\x1b\t" : "\t";
  }
  return applyTerminalModifiers(key, modifiers);
}
