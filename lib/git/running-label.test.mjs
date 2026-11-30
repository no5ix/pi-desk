// The running label gets exactly one "in progress" mark.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { withRunningMark } from "./running-label.ts";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { forkLocalePlugins } = await jiti.import("../i18n/locale-plugins.ts");

test("a reused menu label gains the ellipsis", () => {
  assert.equal(withRunningMark("Fetch its remote"), "Fetch its remote…");
  assert.equal(withRunningMark("Stage all"), "Stage all…");
});

test("a label that already trails off is left alone", () => {
  assert.equal(withRunningMark("Fetching the remotes…"), "Fetching the remotes…");
  assert.equal(withRunningMark("Rebasing branch…"), "Rebasing branch…");
  assert.equal(withRunningMark("Working..."), "Working...");
});

test("every locale's git label ends in one running mark, not two", () => {
  const packs = forkLocalePlugins.map((plugin) => plugin.messages);
  assert.equal(packs.length, 3, "en, zh-CN and zh-TW are the packs the panel can show");
  for (const messages of packs) {
    for (const [key, message] of Object.entries(messages)) {
      if (!key.startsWith("git") || typeof message !== "string") continue;
      const marked = withRunningMark(message);
      const doubled = new RegExp("\u2026\u2026|\\.\\.\\.\\.");
      assert.ok(!doubled.test(marked), `${key}: "${message}" becomes "${marked}"`);
    }
  }
});
