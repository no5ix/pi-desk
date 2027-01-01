import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chatInput = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

test("synced copies, queued messages, and steer messages share one desktop layout at every viewport", () => {
  for (const band of ["composer-device-copies-prepare", "composer-outbox-prepare", "composer-queue-prepare"]) {
    assert.match(chatInput, new RegExp(`className="composer-message-band-prepare ${band}"`),
      `${band} uses the shared composer message-band layout`);
  }

  const shared = css.match(/\.composer-message-band-prepare\s*\{([^}]+)\}/);
  assert.ok(shared, "the shared band wrapper has a layout rule");
  assert.match(shared[1], /margin-inline:\s*18px;/, "all viewports use the desktop 18px inset");
  assert.match(shared[1], /min-width:\s*0;/, "the band can shrink within a narrow composer");
  assert.equal((css.match(/\.composer-message-band-prepare\s*\{/g) ?? []).length, 1,
    "the shared band inset has no mobile-specific override");
  assert.doesNotMatch(css, /\.composer-(?:device-copies|outbox)-prepare\s*\{[^}]*margin-inline:/s,
    "the individual bands cannot drift back to independent horizontal insets");

  assert.match(css, /\.composer-outbox-row\s*\{[^}]*gap:\s*8px;/s,
    "the desktop row spacing is shared at every viewport");
  assert.doesNotMatch(css, /\.composer-outbox-mark\s*\{\s*display:\s*none;/,
    "the queued-message icon is never hidden on mobile");
  assert.doesNotMatch(css, /\.composer-outbox-send-label\s*\{\s*display:\s*none;/,
    "the Send now label is never hidden on mobile");
  assert.doesNotMatch(css, /\.composer-copy-row\s*\{\s*position:\s*relative;/,
    "the synced-device row does not get a separate mobile positioning model");
  assert.doesNotMatch(css, /\.composer-device-copies \.composer-outbox-mark\s*\{[^}]*position:\s*absolute;/s,
    "the synced-device mark stays in the same flex layout as the desktop");
  assert.match(css, /\.composer-copy-use\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*gap:\s*6px;/s,
    "the synced-device action uses the shared desktop spacing");
  assert.doesNotMatch(css, /\.composer-copy-use\s*\{[^}]*padding-left:\s*34px;/s,
    "the synced-device action has no mobile-only icon offset");

  assert.match(css, /\.composer-outbox\s*\{[^}]*box-sizing:\s*border-box;[^}]*width:\s*100%;/s,
    "queued and synced trays fill the same prepare-row width including their borders");
  assert.match(css, /\.composer-copy-use\s*\{[^}]*align-self:\s*stretch;[^}]*min-height:\s*0;[^}]*box-sizing:\s*border-box;/s,
    "the synced-device action stretches to the row's height without adding a minimum of its own");
  assert.doesNotMatch(css, /\.composer-copy-use\s*\{[^}]*min-height:\s*inherit;/s,
    "the synced-device action does not inherit a content-box minimum height that makes it taller than the queued row");
  assert.doesNotMatch(css, /\.composer-copy-use\s*\{[^}]*padding-block:\s*0;/s,
    "the synced-device action keeps the shared preview's vertical padding — that padding is what makes the row's height in both bands; zeroing it made the copies pill shorter than the queued pill");
  assert.match(css, /\.composer-outbox-row-clip\s*>\s*\.composer-outbox-row\s*\{\s*min-height:\s*36px;/,
    "the row's height floor lives on the row inside the clip, for both bands (a queued row once floored at 36px, a copy row at its content) — measured by e2e/composer-band-parity.mjs");
  assert.match(css, /\.composer-outbox-row-clip\.is-closing\s*>\s*\.composer-outbox-row\s*\{\s*min-height:\s*0;/,
    "the closing ghost's row floors at zero so the 0fr fold closes the whole way");
  assert.match(css, /@media\s*\(pointer:\s*coarse\)[\s\S]*?\.composer-outbox-row-clip\s*>\s*\.composer-outbox-row\s*\{\s*min-height:\s*44px;/,
    "the 44px touch floor is the row's, not the queued row's Send-now button's: a copy row has no action column and must not come out shorter");
  assert.doesNotMatch(css, /@media\s*\(max-width:\s*640px\)\s*\{[^@]*\.composer-device-copies-prepare\s*\{\s*margin-inline:\s*0;/,
    "no phone-only flush for the synced band: it shares the 18px band inset with the queued band at every viewport, so both pills' side borders land on the same vertical lines above the composer (e2e/composer-band-parity.mjs measures the edges at 1280 and 390)");
  assert.match(css, /\.composer-outbox-prepare,\n\.composer-device-copies-prepare\s*\{/,
    "both prepare rows share one layout rule (inset, min-width, the dock's transition curve)");

  assert.match(css, /@media\s*\(pointer:\s*coarse\)[\s\S]*?\.composer-outbox-actions button\s*\{\s*min-width:\s*44px;\s*min-height:\s*44px;/,
    "mobile touch targets remain at least 44px");
  assert.match(css, /@media\s*\(pointer:\s*coarse\)[\s\S]*?\.composer-outbox-row\s*\{\s*min-height:\s*44px;/,
    "mobile message rows retain a 44px touch height");
});
