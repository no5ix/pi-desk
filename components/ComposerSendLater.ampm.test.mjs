// Send Later's twelve-hour silence, pinned at the places the reader reads the moment.
//
// The report: "the send later feature is totally broken" — a prompt armed at 11:56, the time
// typed `11` `57` into the native `datetime-local` whose AM/PM segment kept its previous value
// (PM), fired at 11:57 **PM** — twelve hours out, silent, enabled. The scheduler honoured it
// exactly. The fix has three visible halves, and this file pins all three where they are read:
//   * the distance lives on the pill's face, not only in its tooltip — "in 12 h" at a glance;
//   * the picker rows say the far moment in words (`chat.sendLaterSlip`) while it is armed;
//   * the Scheduled page's own `once` field carries the same sentence.
// The pure shape itself (24-hour labels, the slip rule) is pinned by lib/send-later.time.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const composer = readFileSync(new URL("./ComposerSendLater.tsx", import.meta.url), "utf8");
const editor = readFileSync(new URL("./scheduled/ScheduledTaskEditor.tsx", import.meta.url), "utf8");
const en = readFileSync(new URL("../lib/i18n/messages/en.ts", import.meta.url), "utf8");
const zhCN = readFileSync(new URL("../lib/i18n/messages/zh-CN.ts", import.meta.url), "utf8");
const zhTW = readFileSync(new URL("../lib/i18n/messages/zh-TW.ts", import.meta.url), "utf8");

test("the composer pill prints the distance on its face, not only in the tooltip", () => {
  // The armed pill above the composer card and the waiting card's pill both wear the span.
  assert.match(composer, /className="composer-send-later-pill-time">\{label\}<\/span>/);
  const relativeSpans = composer.match(/className="composer-send-later-pill-relative"/g) ?? [];
  assert.ok(relativeSpans.length >= 2,
    "the composer pill and the waiting card's pill must both print formatSendLaterRelative");
  assert.match(composer, /composer-send-later-pill-relative">\{formatSendLaterRelative\(at[!?]\)\}/);
});

test("the picker rows name the twelve-hour suspect while the moment is armed", () => {
  assert.match(composer, /sendLaterIsProbableAmPmSlip\(draft, now\)/);
  assert.match(composer, /t\("chat\.sendLaterSlip",/);
  // A sentence, never a refusal: the far moment must stay sendable.
  assert.doesNotMatch(composer, /slip && (?:\{)?\s*setDraft\(Number\.NaN\)/);
});

test("the Scheduled page's once field carries the same sentence", () => {
  assert.match(editor, /sendLaterIsProbableAmPmSlip\(onceAtMs\)/);
  assert.match(editor, /t\("chat\.sendLaterSlip",/);
});

test("the sentence exists in every locale with its time and distance", () => {
  for (const [name, source] of [["en", en], ["zh-CN", zhCN], ["zh-TW", zhTW]]) {
    const key = source.match(/"chat\.sendLaterSlip": "([^"]+)"/);
    assert.ok(key, `${name} is missing chat.sendLaterSlip`);
    assert.ok(key[1].includes("{time}"), `${name} must name the moment`);
    assert.ok(key[1].includes("{distance}"), `${name} must name the distance`);
  }
});

test("the picker note prints in the sheet's neutral ink, never the refusal's warning ink", () => {
  const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  const slipRule = css.match(/\.composer-send-later-slip-note \{[^}]*\}/);
  assert.ok(slipRule, "app/native-theme.css carries no .composer-send-later-slip-note rule");
  assert.ok(slipRule[0].includes("--text-muted"), "the hint is a notice, not a refusal");
  assert.ok(!slipRule[0].includes("--warning"));
});
