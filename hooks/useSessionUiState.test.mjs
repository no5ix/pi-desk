import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The hook runs against the React stand-in and a scripted fetch: each request
// takes the next answer in line.
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(shimPath);
const { useSessionUiState } = await jiti.import("./useSessionUiState.ts");

const answers = [];
const requests = [];
globalThis.fetch = async (url, init = {}) => {
  const method = init.method ?? "GET";
  requests.push({ url, method, body: init.body === undefined ? undefined : JSON.parse(init.body) });
  const answer = answers.shift();
  if (!answer) throw new Error(`no answer scripted for ${method} ${url}`);
  return answer();
};

const json = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const served = (state) => json(200, { state });
const refused = (status, error) => json(status, { error });
const offline = () => () => Promise.reject(new TypeError("fetch failed"));
const uiState = (revision, extra = {}) => ({ version: 1, revision, sessions: {}, projects: {}, ...extra });

/** Lets the scripted fetches and their JSON bodies resolve, then renders what they set. */
async function settle(hook) {
  for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
  hook.flush();
}

const mounted = [];
test.afterEach(() => {
  for (const hook of mounted.splice(0)) hook.unmount();
  assert.equal(answers.length, 0, "every scripted answer was used");
  requests.length = 0;
});

function render() {
  const hook = renderHook(useSessionUiState);
  mounted.push(hook);
  return hook;
}

/** The same hook with a short deadline, so a test measures the deadline rather than waiting for it. */
function renderWithDeadline(requestTimeoutMs) {
  const hook = renderHook(useSessionUiState, { requestTimeoutMs });
  mounted.push(hook);
  return hook;
}

test("a write that never answers dies at its deadline: the optimistic state cannot stick", async () => {
  // The conversation header's supervisor dot is driven by this store, and a page here spends its
  // browser connection pool on long-lived SSE streams. Over HTTP/1.1 a small POST can therefore sit
  // queued *inside the browser* with no server to time it out, and an unbounded write leaves the dot
  // claiming a switch the server never received — while noteRevision refuses to re-read, because a
  // write is in flight. That is "the supervisor is on, why did nothing come out?".
  answers.push(served(uiState(1)));
  const hook = renderWithDeadline(20);
  await settle(hook);

  const never = () => new Promise(() => undefined);
  answers.push(never);
  const write = hook.result.apply({ action: "set-supervisor", ids: ["s"], supervisor: false });
  hook.flush();
  assert.equal(hook.result.saving, true, "the write is in flight, and the hook says so");

  answers.push(served(uiState(1)));
  assert.equal(await write, false, "the deadline ends the write");
  hook.flush();
  assert.equal(hook.result.saving, false, "and nothing is claimed as settled that the server never answered");
  assert.match(hook.result.error, /timed out/i, "the failure is named, not silent");
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "POST", "GET"], "the server's real state is re-read");
});

test("a read that never answers dies at its deadline and releases the read that is 'already on its way'", async () => {
  answers.push(served(uiState(1)));
  const hook = renderWithDeadline(20);
  await settle(hook);

  // A read that hangs would hold the hook's "a GET is already on its way" gate forever, so news of a
  // pin, an archive or a supervisor flip in another window would stop arriving for the rest of the
  // session. The deadline gives the gate back.
  answers.push(() => new Promise(() => undefined));
  hook.result.noteRevision(2);
  hook.flush();
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "GET"], "the news asked for one read");

  // The deadline is a wall clock, so the test waits past it (the hook's own deadline is 20 ms here).
  await new Promise((resolve) => setTimeout(resolve, 40));
  hook.flush();
  assert.match(hook.result.error, /timed out/i);

  answers.push(served(uiState(4)));
  hook.result.noteRevision(4);
  await settle(hook);
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "GET", "GET"], "a later revision is chased again");
  assert.equal(hook.result.state.revision, 4);
});

test("a failed first GET settles loaded but not synced; a write response syncs it for good", async () => {
  answers.push(refused(500, "disk on fire"));
  const hook = render();
  await settle(hook);
  assert.equal(hook.result.loaded, true);
  assert.equal(hook.result.synced, false, "an empty local state is no server state");
  assert.equal(hook.result.error, "disk on fire");

  // An accepted write adopts the server's answer: synced.
  answers.push(served(uiState(4, { projectOrder: ["/new", "/old"] })));
  const write = hook.result.apply({ action: "add-projects", keys: ["/new"] });
  hook.flush();
  assert.deepEqual(hook.result.state.projectOrder, ["/new"], "applied at once");
  assert.equal(hook.result.synced, false, "not before the server answered");
  assert.equal(await write, true);
  hook.flush();
  assert.equal(hook.result.synced, true);
  assert.equal(hook.result.error, null);
  assert.deepEqual(hook.result.state.projectOrder, ["/new", "/old"]);

  // A refused write whose rollback GET fails too, then a failed refresh: synced stays.
  answers.push(refused(400, "nope"), offline());
  assert.equal(await hook.result.apply({ action: "move-project", projectKey: "/old", anchorKey: "/new", position: "before", add: [] }), false);
  hook.flush();
  assert.equal(hook.result.synced, true);
  assert.equal(hook.result.error, "fetch failed");
  answers.push(offline());
  hook.result.noteRevision(9);
  await settle(hook);
  assert.equal(hook.result.synced, true);
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "POST", "POST", "GET", "GET"]);
});

test("a successful first GET sets loaded and synced together and adopts the server's state", async () => {
  answers.push(served(uiState(2, { projectOrder: ["/b", "/a"] })));
  const hook = render();
  assert.equal(hook.result.loaded, false);
  assert.equal(hook.result.synced, false);
  await settle(hook);
  assert.equal(hook.result.loaded, true);
  assert.equal(hook.result.synced, true);
  assert.equal(hook.result.error, null);
  assert.deepEqual(hook.result.state.projectOrder, ["/b", "/a"]);

  // A later GET that fails keeps both, and the state it had.
  answers.push(refused(503, "busy"));
  hook.result.noteRevision(3);
  await settle(hook);
  assert.equal(hook.result.loaded, true);
  assert.equal(hook.result.synced, true);
  assert.equal(hook.result.error, "busy");
  assert.deepEqual(hook.result.state.projectOrder, ["/b", "/a"]);
});

test("a revision that lands while a read is in flight is chased, so news is never lost behind a slow GET", async () => {
  answers.push(served(uiState(1)));
  const hook = render();
  await settle(hook);
  assert.equal(hook.result.state.revision, 1);

  // A frame says the server is at 2, and the read for it is on its way.
  let release;
  const gate = new Promise((resolve) => { release = (answer) => resolve(answer()); });
  answers.push(() => gate);
  hook.result.noteRevision(2);
  hook.flush();
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "GET"], "the news asked for one read");

  // A second frame arrives while that read is open: no second read, and no
  // losing it — the wanted revision is remembered.
  hook.result.noteRevision(3);
  hook.flush();
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "GET"]);

  // The open read answers with the state as it was at revision 2: the write to
  // 3 landed after the read started, so this answer is too old to be the news.
  // The hook keeps reading until an adopted state reaches the revision it was
  // told about — here twice more: one at 2 (still old), one at 3.
  answers.push(served(uiState(2)));
  answers.push(served(uiState(3, { sessions: { far: { pinnedAt: 9 } } })));
  release(served(uiState(2)));
  await settle(hook);
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "GET", "GET", "GET"], "one read per news that is not settled, and no read after it is");
  assert.equal(hook.result.state.revision, 3);
  assert.deepEqual(Object.keys(hook.result.state.sessions), ["far"], "the pin made in the other window is shown");

  // Settled: the same revision is no news, and nothing reads again.
  hook.result.noteRevision(3);
  hook.flush();
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "GET", "GET", "GET"]);
});
