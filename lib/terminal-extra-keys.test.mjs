import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  applyTerminalModifiers,
  isTerminalModifier,
  NO_TERMINAL_MODIFIERS,
  TERMINAL_EXTRA_KEY_ROWS,
  terminalExtraKeySequence,
} = await jiti.import("./terminal-extra-keys.ts");

const ctrl = { ctrl: true, alt: false, cmd: false, shift: false };
const alt = { ctrl: false, alt: true, cmd: false, shift: false };
const cmd = { ctrl: false, alt: false, cmd: true, shift: false };
const shift = { ctrl: false, alt: false, cmd: false, shift: true };
const both = { ctrl: true, alt: true, cmd: false, shift: false };

test("the strip's rows carry CMD and SHIFT where the character keys used to be", () => {
  assert.deepEqual(TERMINAL_EXTRA_KEY_ROWS[0], ["Escape", "cmd", "shift", "Home", "ArrowUp", "End", "PageUp"]);
  assert.deepEqual(TERMINAL_EXTRA_KEY_ROWS[1], ["Tab", "ctrl", "alt", "ArrowLeft", "ArrowDown", "ArrowRight", "PageDown"]);
  for (const key of ["ctrl", "alt", "cmd", "shift"]) {
    assert.equal(isTerminalModifier(key), true, `${key} latches`);
  }
  for (const key of ["Escape", "Tab", "Home", "ArrowUp"]) {
    assert.equal(isTerminalModifier(key), false, `${key} is a key, not a latch`);
  }
});

test("cursor keys follow xterm's normal and application cursor modes", () => {
  assert.equal(terminalExtraKeySequence("ArrowUp", NO_TERMINAL_MODIFIERS, false), "\x1b[A");
  assert.equal(terminalExtraKeySequence("ArrowLeft", NO_TERMINAL_MODIFIERS, false), "\x1b[D");
  assert.equal(terminalExtraKeySequence("Home", NO_TERMINAL_MODIFIERS, false), "\x1b[H");
  assert.equal(terminalExtraKeySequence("ArrowDown", NO_TERMINAL_MODIFIERS, true), "\x1bOB");
  assert.equal(terminalExtraKeySequence("End", NO_TERMINAL_MODIFIERS, true), "\x1bOF");
});

test("modified cursor and page keys carry xterm's modifier parameter", () => {
  assert.equal(terminalExtraKeySequence("ArrowRight", ctrl, true), "\x1b[1;5C");
  assert.equal(terminalExtraKeySequence("ArrowUp", alt, false), "\x1b[1;3A");
  assert.equal(terminalExtraKeySequence("ArrowUp", shift, false), "\x1b[1;2A");
  assert.equal(terminalExtraKeySequence("Home", both, false), "\x1b[1;7H");
  assert.equal(terminalExtraKeySequence("PageUp", NO_TERMINAL_MODIFIERS, false), "\x1b[5~");
  assert.equal(terminalExtraKeySequence("PageDown", ctrl, false), "\x1b[6;5~");
});

test("CMD is Meta: the alt bit on CSI keys, the ESC prefix on plain keys", () => {
  assert.equal(terminalExtraKeySequence("ArrowLeft", cmd, false), "\x1b[1;3D");
  assert.equal(terminalExtraKeySequence("Escape", cmd, false), "\x1b\x1b");
  assert.equal(terminalExtraKeySequence("Escape", NO_TERMINAL_MODIFIERS, false), "\x1b");
  assert.equal(terminalExtraKeySequence("Tab", NO_TERMINAL_MODIFIERS, false), "\t");
  assert.equal(terminalExtraKeySequence("Tab", alt, false), "\x1b\t");
  assert.equal(terminalExtraKeySequence("Tab", cmd, false), "\x1b\t");
  assert.equal(terminalExtraKeySequence("Tab", shift, false), "\x1b[Z");
});

test("the typed chords the character keys used to send are still reachable", () => {
  assert.equal(applyTerminalModifiers("/", ctrl), "\x1f");
  assert.equal(applyTerminalModifiers("-", ctrl), "\x1f");
  assert.equal(applyTerminalModifiers("-", alt), "\x1b-");
});

test("a one-shot modifier changes one typed character only", () => {
  assert.equal(applyTerminalModifiers("c", ctrl), "\x03");
  assert.equal(applyTerminalModifiers("C", ctrl), "\x03");
  assert.equal(applyTerminalModifiers("[", ctrl), "\x1b");
  assert.equal(applyTerminalModifiers(" ", ctrl), "\x00");
  assert.equal(applyTerminalModifiers("x", alt), "\x1bx");
  assert.equal(applyTerminalModifiers("x", both), "\x1b\x18");
  assert.equal(applyTerminalModifiers("ab", ctrl), "ab");
  assert.equal(applyTerminalModifiers("é", alt), "\x1bé");
  assert.equal(applyTerminalModifiers("c", NO_TERMINAL_MODIFIERS), "c");
});

test("SHIFT is the layout's shift: letters up, digits to symbols, and CTRL composes over it", () => {
  assert.equal(applyTerminalModifiers("c", shift), "C");
  assert.equal(applyTerminalModifiers("1", shift), "!");
  assert.equal(applyTerminalModifiers("/", shift), "?");
  assert.equal(applyTerminalModifiers("-", shift), "_");
  assert.equal(applyTerminalModifiers("é", shift), "é");
  assert.equal(applyTerminalModifiers("c", { ctrl: true, alt: false, cmd: false, shift: true }), "\x03");
  assert.equal(applyTerminalModifiers("/", { ctrl: true, alt: false, cmd: false, shift: true }), "\x7f", "shift turns / into ?; ctrl+? is DEL, what readline knows");
  assert.equal(applyTerminalModifiers("1", { ctrl: true, alt: false, cmd: false, shift: true }), "!", "shift makes it !; ctrl has no encoding for !, so it is sent as typed");
  assert.equal(applyTerminalModifiers("a", { ctrl: false, alt: true, cmd: false, shift: true }), "\x1bA");
});

test("CMD is Meta on typed characters too", () => {
  assert.equal(applyTerminalModifiers("x", cmd), "\x1bx");
  assert.equal(applyTerminalModifiers("c", { ctrl: false, alt: false, cmd: true, shift: true }), "\x1bC");
});
