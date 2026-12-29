import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

async function loadSubject() {
  return import("./fetch-timeout.ts");
}

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** A server that accepts the connection and then never answers. */
function hangingFetch(calls = []) {
  return (url, init) => {
    calls.push(url);
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("AbortError")));
    });
  };
}

test("a hung request rejects at the deadline instead of waiting forever", async () => {
  const { fetchWithDeadline } = await loadSubject();
  globalThis.fetch = hangingFetch();

  const started = Date.now();
  await assert.rejects(
    fetchWithDeadline("/api/sessions/abc", 40),
    // The message has to name the deadline: it is surfaced verbatim in the
    // chat's load-failure panel, and "AbortError" reads like the app cancelled
    // the request on purpose.
    /timed out after 40ms/,
  );
  assert.ok(Date.now() - started < 1_000);
});

test("a hang is retried once and the retry can succeed", async () => {
  const { fetchWithRetry } = await loadSubject();
  const calls = [];
  let attempt = 0;
  globalThis.fetch = (url, init) => {
    attempt++;
    calls.push(url);
    // Mirrors a cold start: the first caller eats the warm-up and gives up,
    // the server finishes that work anyway, so the retry lands warm.
    if (attempt === 1) {
      return new Promise((_r, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("AbortError")));
      });
    }
    return Promise.resolve({ ok: true, status: 200 });
  };

  const res = await fetchWithRetry("/api/sessions/abc", { timeoutMs: 40, retryTimeoutMs: 200 });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);
});

test("both attempts failing surfaces the error so the retry button appears", async () => {
  const { fetchWithRetry } = await loadSubject();
  const calls = [];
  globalThis.fetch = hangingFetch(calls);

  await assert.rejects(
    fetchWithRetry("/api/sessions/abc", { timeoutMs: 30, retryTimeoutMs: 30 }),
    /timed out/,
  );
  assert.equal(calls.length, 2);
});

test("a load the user already navigated away from is not retried", async () => {
  const { fetchWithRetry } = await loadSubject();
  const calls = [];
  globalThis.fetch = hangingFetch(calls);

  await assert.rejects(
    fetchWithRetry("/api/sessions/abc", { timeoutMs: 30, shouldRetry: () => false }),
    /timed out/,
  );
  assert.equal(calls.length, 1);
});

test("the session load that owns the loading state uses a deadline", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
  const body = source.slice(
    source.indexOf("const loadSession = useCallback"),
    source.indexOf("const retryLoad = useCallback"),
  );

  // Switching chats does not remount ChatWindow (AppShell deliberately keeps
  // sessionKey stable), so this one request owns `loading`. A bare fetch here
  // means a hung request leaves "loading session" on screen permanently.
  assert.match(body, /fetchWithRetry\(`\/api\/sessions\/\$\{encodeURIComponent\(sid\)\}\?\$\{params\}`/);
  assert.match(body, /shouldRetry: isCurrent/);
});

test("a healthy request is untouched and leaves no pending timer", async () => {
  const { fetchWithRetry } = await loadSubject();
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200 });

  const res = await fetchWithRetry("/api/sessions/abc", { timeoutMs: 30 });
  assert.equal(res.ok, true);
});

/**
 * The panel reads. A file tree and the Git view used to sit in "Loading…" for one to
 * three minutes with the right sidebar open — the browser's six HTTP/1.1 connections
 * were all held by the page's SSE streams, so the request was queued inside the browser
 * with nothing to react to (measured; docs/agents/client-platform.md). These pin that a
 * panel read reports itself instead of hanging.
 */

test("a panel read that misses its deadline is a named timeout, in the caller's words", async () => {
  const { fetchWithDeadline, isRequestTimeout, PANEL_READ_TIMEOUT_MS, REQUEST_TIMEOUT_CODE } = await loadSubject();

  const error = await fetchWithDeadline("/api/files/project?type=list", PANEL_READ_TIMEOUT_MS, {}, {
    message: "The file list is taking a long time. Retry.",
    fetchImpl: hangingFetch(),
  }).catch((e) => e);

  assert.ok(isRequestTimeout(error), "a caller can tell this from a refusal or a cancel");
  assert.equal(error.code, REQUEST_TIMEOUT_CODE);
  // The words a reader sees are the caller's, translated, not the technical default.
  assert.equal(error.message, "The file list is taking a long time. Retry.");
  assert.equal(error.timeoutMs, PANEL_READ_TIMEOUT_MS);
});

test("the caller's own cancellation wins over the deadline and stays a cancel", async () => {
  const { fetchWithDeadline, isRequestTimeout } = await loadSubject();
  globalThis.fetch = hangingFetch();
  const controller = new AbortController();

  const running = fetchWithDeadline("/api/git/execute", 5_000, { method: "POST" }, { signal: controller.signal });
  controller.abort();
  const error = await running.catch((e) => e);

  assert.ok(error, "the request settles at the cancel, not at the deadline");
  assert.equal(isRequestTimeout(error), false, "and is not told to the reader as a slow request");
});

test("a cancellation handed over in init wins over the deadline too", async () => {
  const { fetchWithDeadline, isRequestTimeout } = await loadSubject();
  globalThis.fetch = hangingFetch();
  const controller = new AbortController();

  const started = Date.now();
  // The shape a bare `fetch` takes: the caller puts its signal in `init`, not in the
  // deadline's options. Dropping it left the request running to the deadline and
  // reported a timeout for a cancel the caller had already asked for.
  const running = fetchWithDeadline("/api/sessions/abc/context", 5_000, { signal: controller.signal });
  controller.abort();
  const error = await running.catch((e) => e);

  assert.ok(Date.now() - started < 1_000, "the request settles at the cancel, not at the deadline");
  assert.equal(isRequestTimeout(error), false, "and is not told to the reader as a slow request");
});

test("a retry never re-asks a caller that already cancelled", async () => {
  const { fetchWithRetry } = await loadSubject();
  const calls = [];
  globalThis.fetch = hangingFetch(calls);
  const controller = new AbortController();

  const running = fetchWithRetry("/api/sessions/abc/context", {
    timeoutMs: 5_000,
    retryTimeoutMs: 5_000,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(running);

  assert.equal(calls.length, 1, "the abort settles the first attempt and no retry follows it");
});

test("the request keeps its own init, and the deadline owns its signal", async () => {
  const { fetchWithDeadline } = await loadSubject();
  const seen = [];
  const fetchImpl = (url, init) => {
    seen.push({ url, method: init.method, body: init.body, hasSignal: Boolean(init.signal) });
    return Promise.resolve({ ok: true, status: 200 });
  };

  const res = await fetchWithDeadline("/api/git/execute", 1_000, {
    method: "POST",
    body: JSON.stringify({ command: "branches" }),
  }, { fetchImpl });

  assert.equal(res.ok, true);
  assert.deepEqual(seen, [{
    url: "/api/git/execute",
    method: "POST",
    body: JSON.stringify({ command: "branches" }),
    hasSignal: true,
  }]);
});

test("a starved read gives its connection back at the deadline", async () => {
  const { fetchWithDeadline } = await loadSubject();
  let signal = null;
  globalThis.fetch = (_url, init) => {
    signal = init.signal;
    return new Promise(() => {}); // Ignores its signal: the race still has to settle.
  };

  await assert.rejects(fetchWithDeadline("/api/files/project?type=list", 30), /timed out/);
  assert.ok(signal, "the request was given a signal to give back");
  // The pool that starved the panel is the thing to release: a request left open would
  // starve the reader's retry too.
  assert.equal(signal.aborted, true);
});

test("the panel reads go through the deadline, not a bare fetch", async () => {
  const { readFile } = await import("node:fs/promises");
  const tree = await readFile(new URL("../components/FileExplorer.tsx", import.meta.url), "utf8");
  const git = await readFile(new URL("../components/git/git-api.ts", import.meta.url), "utf8");

  // The tree's request, the one that printed "No files found" while it was queued.
  assert.match(tree, /fetchWithDeadline\(\s*`\/api\/files\/\$\{encodeFilePathForApi\(dirPath\)\}\?type=list[\s\S]{0,160}PANEL_READ_TIMEOUT_MS/);
  // A listing that hit its deadline is a request the browser never sent, not an empty
  // folder: the tree shows the slow-list sentence with a retry, and `files.noFiles` stays
  // behind the `!error` guard for a folder that really is empty.
  // The sentence is read through a ref. A message function is a new function when the
  // locale is applied, which is after the first paint, and a listing effect that named
  // `t` in its dependency list re-ran in the middle of its own request: the file list
  // that showed no files. The words are still said, at the point the failure is shown.
  assert.match(tree, /isRequestTimeout\(e\) \? words\(\)/);
  assert.match(tree, /const words = \(\) => translateRef\.current\("files\.listTimeout"\);/,
    "the slow-list sentence is the tree's, read when it is needed");
  assert.match(tree, /\) : error \? \(\s*<div className="file-tree-message is-error" role="alert">[\s\S]{0,300}\{t\("common\.retry"\)\}/);
  assert.match(tree, /\{!loading && !error && roots\.length === 0 && \(\s*<div[^>]*>\s*\{t\("files\.noFiles"\)\}/);

  // The Git panel's one command path: every panel read gets a deadline and the reader's
  // own words when it misses, and a timeout arrives as the envelope's coded failure.
  assert.match(git, /fetchWithDeadline\(\s*"\/api\/git\/execute",\s*timeoutMs,[\s\S]{0,400}\{ signal, message: options\.deadlineMessage \},\s*\);/);
  assert.match(git, /isRequestTimeout\(error\)[\s\S]{0,160}new GitRequestError\("TIMEOUT"/);
  // And the read says it is slow before the deadline passes, in all three packs.
  const branch = await readFile(new URL("../components/git/branch/BranchSidebar.tsx", import.meta.url), "utf8");
  assert.match(branch, /branches\.slow \? t\("git\.readSlow"\) : t\("git\.branchesLoading"\)/);
});

test("a request the deadline outran leaves no unhandled rejection behind", async () => {
  const { fetchWithDeadline } = await loadSubject();
  // A server that accepts and never answers, then rejects with the abort's own error the moment
  // the deadline gives the connection back. That rejection belongs to no caller: the race already
  // settled with the timeout's sentence, so an unhandled one is the browser's problem, and WebKit
  // calls it `Canceled`. The dev overlay prints it as `Runtime Canceled` and
  // `unhandledRejection: Canceled: Canceled` — on the panel that only asked for a branch list.
  globalThis.fetch = hangingFetch();

  const leaked = [];
  const observe = (reason) => { leaked.push(reason); };
  process.on("unhandledRejection", observe);
  try {
    await assert.rejects(fetchWithDeadline("/api/git/execute", 20, { method: "POST" }), /timed out/);
    // The abandoned request rejects a tick after the caller was answered; give it every chance to
    // surface before calling the absence a fact.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", observe);
  }
  assert.deepEqual(leaked, [], "the abandoned request is marked handled at the seam that abandoned it");
});

test("the caller's own cancellation stays the caller's", async () => {
  const { fetchWithDeadline } = await loadSubject();
  const controller = new AbortController();
  globalThis.fetch = hangingFetch();
  const leaked = [];
  const observe = (reason) => { leaked.push(reason); };
  process.on("unhandledRejection", observe);
  try {
    const pending = fetchWithDeadline("/api/files/project?type=list", 60_000, {}, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", observe);
  }
  assert.deepEqual(leaked, [], "a cancel the caller asked for is answered to the caller, not to the process");
});

// ------------------------------------------------------------------ the body has its own deadline

test("a response body that goes quiet answers at the deadline", async () => {
  const { readJsonWithDeadline, isRequestTimeout } = await loadSubject();
  // The starved-connection case this file exists for, one stage later: the headers arrive, the
  // body never does. A deadline around `fetch` bounds the headers only, so a caller whose lock
  // release lives after `res.json()` holds that lock forever.
  const response = { json: () => new Promise(() => undefined) };
  const started = Date.now();
  await assert.rejects(readJsonWithDeadline(response, 20), (error) => isRequestTimeout(error));
  assert.ok(Date.now() - started >= 15, "the deadline, not an early rejection, is what answered");
});

test("a body that answers is returned, and a late rejection is not the process's problem", async () => {
  const { readJsonWithDeadline } = await loadSubject();
  assert.deepEqual(await readJsonWithDeadline({ json: () => Promise.resolve({ ok: 1 }) }), { ok: 1 });

  let rejectBody;
  const response = { json: () => new Promise((_resolve, reject) => { rejectBody = reject; }) };
  const leaked = [];
  const observe = (reason) => { leaked.push(reason); };
  process.on("unhandledRejection", observe);
  try {
    await assert.rejects(readJsonWithDeadline(response, 10));
    // The abandoned body rejects a moment later, with nothing left to receive it.
    rejectBody(new Error("stream reset"));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", observe);
  }
  assert.deepEqual(leaked, [], "the abandoned body is marked handled at the seam that abandoned it");
});

test("the engines' transport failures are recognised, in all four spellings", async () => {
  const { isTransportFailure, RequestTimeoutError } = await loadSubject();
  const failures = [
    // WebKit: connection refused, server gone, page navigated out from under the request.
    Object.assign(new TypeError("Load failed"), { name: "TypeError" }),
    new TypeError("Failed to fetch"), // Chrome, and Node's undici
    new TypeError("fetch failed"), // Node's undici, the short form
    new TypeError("NetworkError when attempting to fetch resource."), // Firefox
    new DOMException("The operation was aborted.", "AbortError"),
    new DOMException("Canceled", "Canceled"), // WebKit's own name for the same abort
    new RequestTimeoutError("Request timed out after 20ms", 20),
  ];
  for (const failure of failures) {
    assert.ok(isTransportFailure(failure), `${failure.name}: ${failure.message} is a transport failure`);
  }
});

test("a real defect and a server refusal are not transport failures", async () => {
  const { isTransportFailure } = await loadSubject();
  const kept = [
    // A TypeError from the caller's own code: a message allow-list, not "any TypeError".
    new TypeError("undefined is not an object (evaluating 'tools.map')"),
    // A route's refusal reaches the caller as an Error carrying the route's sentence.
    Object.assign(new Error("session not found"), { name: "AgentCommandError", status: 404 }),
    new Error("HTTP 500"),
    new SyntaxError("Unexpected token < in JSON at position 0"),
    null,
    undefined,
    "Load failed",
  ];
  for (const error of kept) {
    assert.ok(!isTransportFailure(error), `${String(error)} stays loud`);
  }
});


test("a body deadline cancels the stalled response stream", async () => {
  const { readJsonWithDeadline, isRequestTimeout } = await loadSubject();
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"partial":'));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(readJsonWithDeadline(new Response(stream), 20), (error) => isRequestTimeout(error));
  assert.equal(cancelled, true, "the response body reader is cancelled when its deadline expires");
});

test("caller cancellation aborts the response body reader", async () => {
  const { readJsonWithDeadline } = await loadSubject();
  const controller = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream({
    start(streamController) {
      streamController.enqueue(new TextEncoder().encode('{"partial":'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const pending = readJsonWithDeadline(new Response(stream), 1000, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error) => error?.name === "AbortError");
  assert.equal(cancelled, true, "the owning request releases its response stream on abort");
});
