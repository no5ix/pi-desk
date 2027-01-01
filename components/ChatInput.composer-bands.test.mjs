import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chatInput = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

test("synced copies, queued messages, and steer messages share one responsive band inset", () => {
  for (const band of ["composer-device-copies-prepare", "composer-outbox-prepare", "composer-queue-prepare"]) {
    assert.match(chatInput, new RegExp(`className="composer-message-band-prepare ${band}"`),
      `${band} uses the shared composer message-band layout`);
  }
  const shared = css.match(/\.composer-message-band-prepare\s*\{([^}]+)\}/);
  assert.ok(shared, "the shared band wrapper has a layout rule");
  assert.match(shared[1], /margin-inline:\s*18px;/, "desktop bands share an 18px inset");
  assert.match(shared[1], /min-width:\s*0;/, "the band can shrink within a narrow composer");
  assert.match(css, /@media\s*\(max-width:\s*480px\)\s*\{\s*\.composer-message-band-prepare\s*\{\s*margin-inline:\s*10px;/,
    "all three bands share a 10px mobile inset");
  assert.doesNotMatch(css, /\.composer-(?:device-copies|outbox)-prepare\s*\{[^}]*margin-inline:/s,
    "the individual bands cannot drift back to independent horizontal insets");

  assert.match(css, /@media\\s*\\(max-width:\\s*480px\\)[\\s\\S]*?\\.composer-copy-row\\s*\\{\\s*position:\\s*relative;/,
    "mobile device-copy marks are positioned without taking preview width");
  assert.match(css, /\\.composer-copy-use\\s*\\{\\s*box-sizing:\\s*border-box;\\s*width:\\s*100%;\\s*padding-left:\\s*34px;/,
    "the synced-device preview pill spans the full queued-row width on mobile");
});
