import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chatInput = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const outbox = await readFile(new URL("./ComposerOutbox.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

/**
 * The composer's queue bands open in ONE phase.
 *
 * The report: `Send now` on a queued prompt opens the steering panel above the composer, and
 * the appearance reads as two animations — the band (the `ComposerPrepareRow` grid track) rises
 * and fades while every row inside it fades and slides a second time. The band's curve is the
 * entrance of the rows that mount with it; only a row joining a band that is ALREADY open fades
 * in on its own (`composer-queue-row-in` / `composer-outbox-row-in`).
 *
 * The gate is React-side and taken at the row's mount, never a CSS rule toggled with the band:
 * applying the `animation` property to an existing node starts the animation that frame, so a
 * class flipped on later would fire the very fade this suppresses after the band settled.
 */

test("the band's settle decides which rows animate, and the class lands at the row's mount", () => {
  assert.match(chatInput, /function useComposerBandSettled\(open: boolean\)/,
    "the settle of a band's opening curve is one named rule");
  assert.match(chatInput, /COMPOSER_BAND_SETTLE_MS/, "it outlasts --dur-prepare-row (220ms) by a couple of frames");
  assert.match(chatInput, /useState\(false\)[\s\S]*?setSettled\(false\)/,
    "a band that mounts open is NOT settled at its first render: its rows ride the band");
  assert.match(chatInput, /window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches/,
    "reduce has no curve to settle behind");
  // The queue panel: rows take the class at mount and keep it for their life.
  assert.match(chatInput, /function QueuedMessageRow\(\{[^)]*bandSettled[^)]*bandSettled: boolean/,
    "the steer row is told whether the band has settled");
  assert.match(chatInput, /const \[joining\] = useState\(bandSettled\);/,
    "joining is captured at the row's mount and never re-decided");
  assert.match(chatInput, /className=\{`composer-queue-row\$\{joining \? " is-joining" : ""\}`\}/,
    "the class rides the row's own markup");
  assert.match(chatInput, /<QueuedMessageRow[^>]*bandSettled=\{queueBandSettled\}/, "the queue panel passes the settle");
  assert.match(chatInput, /<ComposerOutbox[^>]*bandSettled=\{outboxBandSettled\}/, "the outbox tray passes the settle");
  // The tray: same rule, ghosts included (a closing ghost never fades IN).
  assert.match(outbox, /const \[joining\] = useState\(bandSettled\);/,
    "the tray row captures joining at its mount too");
  assert.match(outbox, /bandSettled=\{closing \? false : bandSettled\}/,
    "a closing ghost rides the clip's close, never an in-animation");
  assert.match(outbox, /composer-outbox-row\$\{closing \? " is-leaving" : ""\}\$\{joining \? " is-joining" : ""\}/);
});

test("the Send now hand-off folds the tray before the panel opens, and the dock margin rides a curve", () => {
  assert.match(chatInput, /const COMPOSER_TRAY_FOLD_MS = 320;/,
    "the panel's rise is phase two: the tray's fold (clip, band, ghost, commit lag) is phase one");
  assert.match(chatInput, /if \(trayWasOpenRef\.current && !pendingOpen\) trayFoldEndsAtRef\.current = Date\.now\(\) \+ COMPOSER_TRAY_FOLD_MS;/,
    "a tray that starts folding is a deadline the panel respects");
  assert.match(chatInput, /: pendingOpen\s*\?\s*COMPOSER_TRAY_FOLD_MS/,
    "a tray open at the steering commit (pi's queue_update lands first, the snapshot ~40ms later) defers the panel: opening over a tray that is about to fold is the rise-then-sink");
  assert.match(chatInput, /open=\{queueBandOpen\} className="composer-message-band-prepare composer-queue-prepare"/,
    "the panel's band opens on the serialized flag, not the raw list length, and rides the shared message-band inset");
  assert.match(css, /\.composer-outbox-prepare,[\s\S]*?\{[\s\S]*?transition:[\s\S]*?margin-bottom var\(--dur-prepare-row\) var\(--ease-fold\)/,
    "the -12px dock flips on the band's curve, never as a one-frame 12px step of the panel above");
  assert.match(css, /\.composer-outbox-prepare,\s*\.composer-device-copies-prepare \{ transition: none; \}/,
    "reduce takes the transition too, on both docked bands");
});

test("the resting row carries no animation; only is-joining animates, reduce carries none", () => {
  const queueStart = css.search(/\.composer-queue-row \{\n  display: flex/);
  const queueRule = css.slice(queueStart, css.indexOf("@keyframes composer-queue-row-in"));
  assert.ok(queueStart >= 0 && !/\n  animation:/.test(queueRule.slice(0, queueRule.indexOf(".composer-queue-row.is-joining"))),
    ".composer-queue-row itself must not animate: a row mounted with the opening band is static");
  assert.match(css, /\.composer-queue-row\.is-joining \{[\s\S]*?animation: composer-queue-row-in/,
    "a steer joining the open panel fades in on the composer's curve");
  assert.match(css, /\.composer-outbox-row\.is-joining \{[\s\S]*?animation: composer-outbox-row-in/,
    "a row joining the open tray fades in on the composer's curve");
  const trayStart = css.search(/\.composer-outbox-row \{\n  display: flex/);
  const trayRule = css.slice(trayStart, css.indexOf("@keyframes composer-outbox-row-in"));
  assert.ok(trayStart >= 0 && !/\n  animation:/.test(trayRule.slice(0, trayRule.indexOf(".composer-outbox-row.is-joining"))),
    ".composer-outbox-row itself must not animate");
  assert.match(css, /prefers-reduced-motion: reduce\)[\s\S]{0,200}?\.composer-queue-row,?[\s\S]{0,80}?\.composer-queue-row\.is-joining \{ animation: none; \}/,
    "reduce silences the joining fade too — and its specificity must match, the media rule is equal weight and later");
  assert.match(css, /\.composer-outbox-row,\s*\.composer-outbox-row\.is-joining,\s*\.composer-outbox-row-clip \{ animation: none; \}/,
    "reduce silences the tray's row animations in full");
});
