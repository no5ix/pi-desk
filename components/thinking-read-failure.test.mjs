// A deferred reasoning read that fails has to say why, somewhere a report can be chased
// from.
//
// The card keeps its preview and never wears a status code (e2e/thinking-deferred-404.mjs
// pins that), so the console line is the only witness left. The one that shipped printed
// the Error object, and the desktop webview serialises an Error as `[object Error]`: the
// report that arrived named the address and nothing else, so "the entry is not in that
// file" and "the server is down" were the same line. The reason is now a sentence built by
// one function, and the attempt count rides with it.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});

const {
  describeThinkingReadError,
  ThinkingEntryMissingError,
  ThinkingLoadError,
} = await jiti.import("./MessageView.tsx");

test("the missing entry, a server failure and a refusal are three different sentences", () => {
  const missing = describeThinkingReadError(new ThinkingEntryMissingError());
  const server = describeThinkingReadError(new ThinkingLoadError(503));
  const refused = describeThinkingReadError(new ThinkingLoadError(403));

  assert.match(missing, /no such entry/, `the 404 says what is missing (${missing})`);
  assert.match(missing, /404/, `the code stays in the console line (${missing})`);
  assert.match(server, /server failed/, `a 5xx says the server failed (${server})`);
  assert.match(server, /503/, `with its code (${server})`);
  assert.match(refused, /refused/, `a 4xx is not a server failure (${refused})`);
  assert.notEqual(server, refused, "the two outcomes must not read the same");
});

test("a plain error is printed as words, never as [object Error]", () => {
  const text = describeThinkingReadError(new Error("Invalid thinking response"));
  assert.equal(text, "Error: Invalid thinking response");
  assert.equal(describeThinkingReadError("boom"), "boom");
  assert.equal(describeThinkingReadError(undefined), "undefined");
  // The whole report this test exists to kill: an object handed to the console is
  // serialised as `[object Error]` in the desktop webview.
  assert.ok(!describeThinkingReadError(new Error("boom")).includes("[object"));
});

test("the console line carries the address, the reason and the attempt count", async () => {
  const source = (await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const warn = /console\.warn\("\[thinking\] deferred content unavailable", \{([\s\S]*?)\}\);/.exec(source);
  assert.ok(warn, "one console line reports the failed read");
  const fields = warn[1];
  assert.match(fields, /\bsessionId\b/, "the session the read asked");
  assert.match(fields, /\bentryId\b/, "the entry the read asked");
  assert.match(fields, /\bblockIndex\b/, "the block the read asked");
  assert.match(fields, /reason: describeThinkingReadError\(error\)/, "the reason, in words");
  assert.match(fields, /attempts:/, "how many tries the ladder spent");
  assert.ok(
    !/(^|[^A-Za-z])error[,:]?\s*[,}]/.test(fields.replace(/reason: describeThinkingReadError\(error\)/g, "")),
    "the raw Error is never the payload — it serialises as `[object Error]`",
  );
});
