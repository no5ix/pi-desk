import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { isSingleLink } from "./formatting.ts";

test("Markdown URL validation parses without lookbehind", async () => {
  const source = await readFile(new URL("./formatting.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\\(\\?<\\!/);
});

test("Markdown URL validation keeps valid host forms", () => {
  for (const url of [
    "https://example.com",
    "https://sub.example.com/path?q=1",
    "https://foo-bar.example.com",
    "https://localhost:30142",
    "http://192.168.1.33:30142",
    "https://[2001:db8::1]/",
    "https://xn--bcher-kva.example",
  ]) {
    assert.equal(isSingleLink(url), true, url);
  }
});

test("Markdown URL validation rejects host labels that begin or end with a hyphen", () => {
  for (const url of [
    "https://-example.com",
    "https://example-.com",
    "https://example.c-",
    "https://example.com-",
  ]) {
    assert.equal(isSingleLink(url), false, url);
  }
});
