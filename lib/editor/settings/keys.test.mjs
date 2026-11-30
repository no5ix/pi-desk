import assert from "node:assert/strict";
import test from "node:test";

/**
 * The chord codec: the words a reader types, and the number Monaco registers.
 *
 * Two failure modes this file is written against.
 *
 *  - `mod` and `ctrl` are not the same word. In Monaco's own semantics `mod` is
 *    CtrlCmd (⌘ on a Mac, Ctrl elsewhere) and `ctrl` is WinCtrl (the Windows key,
 *    Ctrl on Windows/Linux). A codec that treated them alike would write one
 *    shortcut that silently means a different key on each platform, and a reader
 *    who pressed Ctrl+S on a Mac and typed `ctrl+s` would get the Windows key.
 *  - The numbers are two 16-bit halves. A sequence (`mod+k mod+s`) is one number;
 *    a codec that packed it as one chord would drop the second key, and Monaco
 *    would answer the first key alone — a shortcut that fires early.
 */

async function load() {
  return import("./keys.ts");
}

test("a sequence round-trips through the number", async () => {
  const { parseKeybinding, keybindingOf, chordOf } = await load();
  const parsed = parseKeybinding("mod+k mod+s");
  assert.equal(parsed.error, null);
  assert.equal(parsed.chords.length, 2);
  assert.equal(parsed.chord, "mod+k mod+s");

  const number = keybindingOf("mod+k mod+s");
  assert.ok(number !== null);
  // The second chord lives in the high half; the low half alone is `mod+k`.
  assert.equal(chordOf(number & 0xffff), "mod+k");
  assert.equal(chordOf(number), "mod+k mod+s");
  assert.equal(keybindingOf(chordOf(number)), number, "the words a reader sees must produce the same number");
});

test("`mod` is CtrlCmd and `ctrl` is WinCtrl, as Monaco counts them", async () => {
  const { keybindingOf, parseKeybinding } = await load();
  const { KEYMOD_BITS } = await import("./monaco-generated.ts");
  const mod = keybindingOf("mod+s");
  const ctrl = keybindingOf("ctrl+s");
  assert.notEqual(mod, ctrl, "the two words are different keys");
  assert.ok(mod & KEYMOD_BITS.CtrlCmd);
  assert.ok(ctrl & KEYMOD_BITS.WinCtrl);
  assert.ok(!(ctrl & KEYMOD_BITS.CtrlCmd), "`ctrl+s` must not arm the Mac's ⌘");
  assert.equal(parseKeybinding("cmd+s").chord, "mod+s", "the words a Mac reader reaches for are accepted");
  assert.equal(parseKeybinding("super+s").chord, "mod+s");
  assert.equal(parseKeybinding("command+s").chord, "mod+s");
});

test("the label is the platform's own ink", async () => {
  const { keybindingLabel, keybindingOf } = await load();
  const number = keybindingOf("mod+k mod+s");
  assert.equal(keybindingLabel(number, "mac"), "⌘K ⌘S");
  assert.equal(keybindingLabel(number, "windows"), "Ctrl+K Ctrl+S");
  assert.equal(keybindingLabel(keybindingOf("alt+down"), "mac"), "⌥↓");
  assert.equal(keybindingLabel(keybindingOf("shift+f8"), "linux"), "Shift+F8");
  // Documented consequence of `ctrl` being WinCtrl: the label says the Windows key
  // on a Windows machine, and ⌃ on a Mac. This is the honest reading, not a bug.
  assert.equal(keybindingLabel(keybindingOf("ctrl+shift+z"), "windows"), "Win+Shift+Z");
  assert.equal(keybindingLabel(keybindingOf("ctrl+shift+z"), "mac"), "⌃⇧Z");
});

test("a word Monaco has no code for is refused by name", async () => {
  const { parseKeybinding, keybindingOf } = await load();
  assert.match(parseKeybinding("hyper+x").error ?? "", /unknown modifier "hyper"/);
  assert.match(parseKeybinding("mod+chord").error ?? "", /unknown key "chord"/);
  assert.equal(parseKeybinding("").error, "empty");
  assert.equal(keybindingOf("hyper+x"), null);
});

test("the words a reader reaches for resolve to Monaco's spellings", async () => {
  const { parseKeybinding, KNOWN_KEY_WORDS, chordOf, keybindingOf } = await load();
  for (const [typed, expected] of [
    ["alt+down", "alt+down"],
    ["mod+enter", "mod+enter"],
    ["shift+tab", "shift+tab"],
    ["mod+shift+pgdn", "mod+shift+pagedown"],
    ["mod+`", "mod+`"],
    ["mod+shift+[", "mod+shift+["],
  ]) {
    assert.equal(parseKeybinding(typed).chord, expected, `${typed} should read as ${expected}`);
  }
  assert.ok(KNOWN_KEY_WORDS.includes("f8") && KNOWN_KEY_WORDS.includes("space"));
  // A key code Monaco's defaults use must be printable, and the backslash/quote
  // rows are the ones a naive scanner drops (their literals carry an escape).
  for (const word of ["\\", "'", "quote", "backslash"]) {
    assert.ok(chordOf(keybindingOf(`mod+${word}`)), `mod+${word} must decode to words`);
  }
});

test("the default chords are read from Monaco, and a command with no chord is absent", async () => {
  const { MONACO_DEFAULT_CHORDS } = await load();
  const marker = MONACO_DEFAULT_CHORDS.get("editor.action.marker.nextInFiles");
  assert.ok(marker, "f8 is Monaco's default");
  assert.deepEqual(marker.map((rule) => rule.chord), ["f8"], "Go to Next Problem ships one chord; shift+f8 is the *previous* problem's own command, and a scan that reads past the registration gives it to this one");
  assert.ok(marker.every((rule) => rule.when === "editorFocus"));
  // A command with a secondary chord of its own is the pair an unbind can split.
  const cancel = MONACO_DEFAULT_CHORDS.get("cancelSelection");
  assert.deepEqual(cancel.map((rule) => rule.chord), ["escape", "shift+escape"], "escape is primary, shift+escape the secondary — the secondary is the last property of the block, so a scan that needs a trailing comma loses it");
  // `editor.action.find` has no default chord in Monaco; Pi Desk supplies one, and the
  // page must be able to tell "no key from Monaco" from "no key at all".
  assert.equal(MONACO_DEFAULT_CHORDS.has("editor.action.find"), false);
});
