import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// Publishing one message to the ntfy topic. The publisher never throws (a notification must not
// break a finished task's handler), so its one visible trace is the sentence it returns and the
// announcer logs: "no ntfy message" and "the proxy refused" and "the topic is gone" are three
// different news, and `fetch` reports all three as `TypeError: fetch failed` with the real reason
// moved into `cause`.
const { publishNtfyMessage } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./ntfy-publish.ts");

const SETTINGS = { enabled: true, serverUrl: "https://ntfy.sh", topic: "pi-web-test" };
const withFetch = (fetch) => ({ settings: () => SETTINGS, fetch });

test("a transport failure names the cause, not just `fetch failed`", async () => {
  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), { code: "ECONNREFUSED" });
  const result = await publishNtfyMessage(
    { title: "Task finished" },
    withFetch(async () => { throw Object.assign(new TypeError("fetch failed"), { cause }); }),
  );

  assert.equal(result.status, "failed");
  assert.ok(result.sent === false);
  assert.match(result.error, /fetch failed/);
  assert.match(
    result.error,
    /ECONNREFUSED/,
    `the reason the message never arrived is the diagnosis the log carries: ${result.error}`,
  );
});

test("the deadline is reported as a timeout", async () => {
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const result = await publishNtfyMessage({ title: "Task finished" }, withFetch(async () => { throw timeout; }));

  assert.equal(result.status, "failed");
  assert.match(result.error, /timed out/);
});

test("a topic that answered is reported with its own words", async () => {
  const result = await publishNtfyMessage(
    { title: "Task finished" },
    withFetch(async () => new Response("topic not found", { status: 404 })),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.statusCode, 404);
  assert.match(result.error, /topic not found/);
});
