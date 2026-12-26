import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("the reasoning menu is a hub page anchored by the placement engine", async () => {
  // The reasoning levels render inside the `+` hub (ComposerReasoningRows), whose
  // panel is placed by composer-panel-placement: anchored to the hub's own box,
  // never a fixed left/right guess that a phone's containing block could squeeze.
  const hub = await readFile(new URL("./ComposerPlusMenu.tsx", import.meta.url), "utf8");
  assert.match(hub, /<ComposerReasoningRows/);
  assert.match(hub, /\.\.\.\(anchoring \? \{ left: anchoring\.left, width: anchoring\.width \} : \{ left: 0 \}\)/);
});
