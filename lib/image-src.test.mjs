/**
 * The `src` an `<img>` may carry.
 *
 * React's warning is not cosmetic: `src=""` is a relative URL, so the browser
 * requests **the page** and the app's own HTML lands in an image element — one
 * extra document download per rendered element, on every chat that shows a
 * target-less image. The guard lives in `lib/image-src.ts` so every renderer that
 * turns text into an image answers the same way, and this file pins both halves:
 * the rule, and the renderers that go through it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { usableImageSrc } from "./image-src.ts";

const read = (file) => readFile(new URL(file, import.meta.url), "utf8");

test("a src the browser could fetch survives; an empty one does not", () => {
  assert.equal(usableImageSrc("https://example.com/a.png"), "https://example.com/a.png");
  assert.equal(usableImageSrc("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");
  assert.equal(usableImageSrc("/api/files/src/a.png?type=read"), "/api/files/src/a.png?type=read");
  assert.equal(usableImageSrc(""), null);
  assert.equal(usableImageSrc("   "), null);
  assert.equal(usableImageSrc(null), null);
  assert.equal(usableImageSrc(undefined), null);
});

test("the renderers that build an image from text ask the guard before the element", async () => {
  const [markdownBody, fileViewer, messageView] = await Promise.all([
    read("../components/MarkdownBody.tsx"),
    read("../components/FileViewer.tsx"),
    read("../components/MessageView.tsx"),
  ]);
  // The chat's markdown and the file panel's preview: a document that writes
  // `![]()` has no target, and an empty one is the page's own URL.
  for (const [name, source] of [["MarkdownBody", markdownBody], ["FileViewer", fileViewer]]) {
    assert.ok(
      source.includes('from "@/lib/image-src"'),
      `${name} must import the image src guard`,
    );
    assert.match(
      source,
      /usableImageSrc\([\s\S]{0,200}?\)\s*\?\?\s*undefined/,
      `${name} must pass the src through the guard, with no attribute when it is empty`,
    );
  }
  // A streamed image block can carry no bytes yet: the row is skipped, not drawn
  // with an empty src.
  assert.match(
    messageView,
    /const src = imageSource\(img\);[\s\S]{0,200}?if \(!src\) return null;/,
    "the user message's image gallery must skip a block with no bytes",
  );
});
