import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyPress, CALENDAR_INDICATOR_ZONE } from "./datetime-input.ts";

/**
 * The rule this pins is the one that made the first fix "totally broken": a `datetime-local`
 * field's segments are **not** DOM nodes (Chromium's shadow root for the field is closed), so a
 * press is attributed by measurement, and every direction the reader can aim has to land
 * somewhere sensible — the hour types, the date and the field's calendar glyph open.
 */
const FIELD = { fieldLeft: 100, fieldRight: 442, contentLeft: 111, contentRight: 431, textWidth: 136, separatorX: 233 };
const MIRRORED = { fieldLeft: 100, fieldRight: 442, contentLeft: 111, contentRight: 431, textWidth: 136, separatorX: 305, rtl: true };

test("a press left of the separator is the date half", () => {
  assert.equal(classifyPress({ ...FIELD, x: 150 }), "date");
  assert.equal(classifyPress({ ...FIELD, x: 225 }), "date");
});

test("a press past the separator is the time half — the report this exists for", () => {
  assert.equal(classifyPress({ ...FIELD, x: 238 }), "time");
  assert.equal(classifyPress({ ...FIELD, x: 246 }), "time");
});

test("the field's calendar glyph keeps its press", () => {
  assert.equal(classifyPress({ ...FIELD, x: 442 - CALENDAR_INDICATOR_ZONE / 2 }), "indicator");
  assert.equal(classifyPress({ ...FIELD, x: 441 }), "indicator");
});

test("the empty plate past the field's text is the glyph's side, never a dead zone", () => {
  // The field is wider than its text; a press in the space at its right used to be classified as
  // "time" and swallowed, which is how "even if I click it, nothing happens" was born.
  const wide = { ...FIELD, fieldRight: 700, contentRight: 689 };
  assert.equal(classifyPress({ ...wide, x: 660 }), "indicator");
  assert.equal(classifyPress({ ...wide, x: 240 }), "time");
});

test("a mirrored field mirrors the halves and the glyph", () => {
  assert.equal(classifyPress({ ...MIRRORED, x: 400 }), "date");
  assert.equal(classifyPress({ ...MIRRORED, x: 300 }), "time");
  assert.equal(classifyPress({ ...MIRRORED, x: 101 }), "indicator");
  assert.equal(classifyPress({ ...MIRRORED, x: 200 }), "indicator");
});

test("with no separator located, the measured text width splits the field", () => {
  const noSeparator = { ...FIELD, separatorX: null };
  assert.equal(classifyPress({ ...noSeparator, x: 120 }), "date");
  assert.equal(classifyPress({ ...noSeparator, x: 235 }), "time");
});

test("with nothing measurable, the field's midpoint splits it and the glyph survives", () => {
  const blind = { fieldLeft: 100, fieldRight: 300, contentLeft: 111, textWidth: null, separatorX: null };
  assert.equal(classifyPress({ ...blind, x: 120 }), "date");
  assert.equal(classifyPress({ ...blind, x: 280 }), "indicator");
});

test("a field with no width attributes nothing, and never opens the picker on the reader's behalf", () => {
  assert.equal(classifyPress({ fieldLeft: 10, fieldRight: 10, contentLeft: 10, textWidth: null, separatorX: null, x: 10 }), "time");
});

test("time-segment clicks are still suppressed when showPicker is unavailable", () => {
  const source = readFileSync("lib/datetime-input.ts", "utf8");
  assert.match(source, /const canOpenPicker = typeof input\.showPicker === "function"/);
  assert.match(source, /if \(press === "time"\) \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?return press;/);
  assert.match(source, /if \(!canOpenPicker\) return press;/, "date and indicator clicks retain native picker behavior without showPicker");
});

test("both datetime-local inputs answer their click to the shipped handler", () => {
  for (const path of ["components/ComposerSendLater.tsx", "components/scheduled/ScheduledTaskEditor.tsx"]) {
    const source = readFileSync(path, "utf8");
    assert.match(source, /type="datetime-local"/, `${path} renders a datetime-local field`);
    assert.match(source, /onClick=\{suppressCalendarOnTimeSegment\}/, `${path} hands its click to lib/datetime-input`);
    assert.match(source, /from "@\/lib\/datetime-input"/, `${path} imports the one implementation`);
  }
});

test("a time-segment press with the picker open is the press that dismisses it", () => {
  const source = readFileSync("lib/datetime-input.ts", "utf8");
  // There is no `hidePicker()`: the widget light-dismisses on a press outside itself, so the app's
  // suppression stands down for that press — the report "with the date picker open, clicking the
  // hour/minute should make the date picker disappear". Suppressing that press is what kept the
  // calendar on the screen over the field the reader was typing in.
  assert.match(source, /if \(pickerIsOpen\(input\)\) return press;\n\s*event\.preventDefault\(\);/);
  // The open state is remembered at the app's own `showPicker()` call and forgotten at the
  // platform's own closings. Guessing it from the field's focus is not the same fact: the field
  // keeps focus while its calendar is open, and keeps it when the calendar is gone.
  assert.match(source, /const openPickers = new WeakMap<HTMLInputElement, \(\) => void>\(\);/);
  assert.match(source, /input\.showPicker\(\);\n\s*watchForDismissal\(input\);/);
  assert.match(source, /const PICKER_DISMISS_EVENTS = \["blur", "cancel", "change", "input"\]/);
  // Typing in a segment is not a closing; only Escape counts among the keys.
  assert.match(source, /event\.type === "keydown" && \(event as KeyboardEvent\)\.key !== "Escape"/);
});

test("the moment row keeps the field's press and confirms on its own area", () => {
  const source = readFileSync("components/ComposerSendLater.tsx", "utf8");
  assert.match(source, /onClick=\{suppressCalendarOnTimeSegment\}/, "the field's click is the shipped handler, not a wrapper");
  assert.match(source, /pickRef\.current\?\.contains\(event\.target\)\) return;/, "a press on the field edits the moment, it does not confirm it");
  assert.match(source, /confirmPick\(\);\n\s*\}\}/, "the row's own area is the press that confirms the moment");
});

test("the moment fields keep the browser's plate and take the app's accent", () => {
  const css = readFileSync("app/native-theme.css", "utf8");
  assert.match(
    css,
    /:is\(input\[type="datetime-local"\], input\[type="date"\], input\[type="time"\]\) \{\n {2}accent-color: var\(--field-accent\);/,
    "the plate's colour is the app's own, taken from the accent the browser part reads",
  );
  const tokenLines = css.split("\n").filter((line) => line.trim().startsWith("--field-accent:"));
  assert.ok(tokenLines.length >= 2, `the token is declared in both theme blocks (${tokenLines.length})`);
  assert.ok(tokenLines.every((line) => line.includes("#007BFE")), `the token is the blue the reader asked for: ${tokenLines.join(" | ")}`);
  // The plate is the browser's focused-state painting. A `background-color` on the segments' base
  // state swallows it (and paints every segment at once, because `:focus` never matches those
  // parts), which is the regression that made "the blue around the hour I adjusted" disappear.
  assert.ok(
    !/-webkit-datetime-edit-[^{]*\{[^}]*(background-color:\s*transparent|outline:\s*none)/.test(css),
    "no rule clears the datetime segments' plate or ring",
  );
  assert.match(
    css,
    /:is\(input\[type="datetime-local"\], input\[type="date"\], input\[type="time"\]\):focus-visible \{\n {2}outline: 2px solid var\(--focus-ring\) !important;/,
    "the field wears the app's ring over the global `outline: none !important` reset",
  );
});
