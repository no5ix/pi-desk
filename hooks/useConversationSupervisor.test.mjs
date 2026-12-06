import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

/**
 * The conversation header's **supervisor switch**, driven as a hook.
 *
 * The dot is a switch for a decision made in the **runtime** process: at a run's end
 * `lib/agent-supervisor.ts` re-reads this conversation's record in `pi-web-session-state.json` to
 * decide whether to ask the conversation to finish its task, and `lib/task-completion-server.ts`
 * reads the same record to decide whether to announce the run. The only state that matters is the one
 * the server stored, and the bug this file pins is the one that breaks that: a flip painted on in the
 * browser while its write never reached the server leaves a conversation unsupervised behind a dot
 * that says it is watched — the "the switch is on, why didn't the supervisor come out?" report.
 *
 * The rules measured here:
 *   - on is the absence of a record, and the state is read from the server at mount;
 *   - a flip is the inverse of what the dot **shows**, so a click before the server's state has landed
 *     flips to on rather than muting the conversation the reader was switching on;
 *   - a flip is applied at once, and `saving` marks it as a request the server has not answered;
 *   - a flip the server does not answer rolls back to the server's record and reports `failed`, so the
 *     dot's ink is always the state the supervisor will read;
 *   - a flip that lands becomes the server's record, and `failed` clears;
 *   - a hook with no conversation flips the browser's **standing choice** for the conversation about to
 *     be born, is settled at once (a local answer needs no server), and POSTs nothing (no id, no record).
 *
 * The bus's revision path (a switch flipped in another window) is pinned by
 * `components/AppShell.supervisor.test.mjs` and exercised at the store level by
 * `hooks/useSessionUiState.test.mjs`, together with the request deadline.
 */
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(shimPath);
const { useConversationSupervisor } = await jiti.import("./useConversationSupervisor.ts");

const SESSION = "01a2417e-c786-7761-a800-454c4ad345dd";

/** The state file's shape, with this conversation's supervisor record. */
function state(revision, supervisor) {
  const sessions = supervisor === undefined ? {} : { [SESSION]: { supervisor } };
  return { version: 1, revision, sessions, projects: {} };
}

const served = (revision, supervisor) => () =>
  new Response(JSON.stringify({ state: state(revision, supervisor) }), { status: 200, headers: { "Content-Type": "application/json" } });
const refused = (status, error) => () =>
  new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } });

const answers = [];
const requests = [];
globalThis.fetch = async (url, init = {}) => {
  const method = init.method ?? "GET";
  requests.push({ method, body: init.body === undefined ? undefined : JSON.parse(init.body) });
  const answer = answers.shift();
  if (!answer) throw new Error(`no answer scripted for ${method} ${url}`);
  return answer();
};

const mounted = [];
async function settle(hook) {
  for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
  hook.flush();
}

test.afterEach(() => {
  for (const hook of mounted.splice(0)) hook.unmount();
  assert.equal(answers.length, 0, "every scripted answer was used");
  requests.length = 0;
});

function render(sessionId = SESSION) {
  const hook = renderHook(useConversationSupervisor, sessionId);
  mounted.push(hook);
  return hook;
}

test("the switch defaults on, from one read of the server's state", async () => {
  answers.push(served(3));
  const hook = render();
  await settle(hook);
  assert.equal(hook.result.enabled, true, "on is the absence of a record");
  assert.equal(hook.result.synced, true, "and the answer is the server's, not an empty local state");
  assert.equal(hook.result.saving, false);
  assert.equal(hook.result.failed, false);
  assert.deepEqual(requests.map(({ method }) => method), ["GET"], "one read, and no stream of the dot's own");
});

test("a flip is applied at once and marked as unsettled while the write is open", async () => {
  answers.push(served(1));
  const hook = render();
  await settle(hook);
  assert.equal(hook.result.enabled, true);

  // The server is slow to answer the write, so the dot has moved and the write is still a request.
  let release;
  const gate = new Promise((resolve) => { release = () => resolve(served(2, false)()); });
  answers.push(() => gate);
  const write = hook.result.toggle();
  await new Promise((resolve) => setImmediate(resolve));
  hook.flush();
  assert.equal(hook.result.enabled, false, "the flip is applied at once");
  assert.equal(hook.result.saving, true, "and marked as a request the server has not answered");
  assert.deepEqual(requests[1], { method: "POST", body: { action: "set-supervisor", ids: [SESSION], supervisor: false } },
    "the flip is for this conversation, by its id");

  release();
  assert.equal(await write, true);
  hook.flush();
  assert.equal(hook.result.saving, false, "the server answered, so the dot is settled");
  assert.equal(hook.result.failed, false);
  assert.equal(hook.result.enabled, false, "the server's record is the state on screen");
});

test("a flip the server never answers rolls back to its record and says so", async () => {
  answers.push(served(1));
  const hook = render();
  await settle(hook);
  assert.equal(hook.result.enabled, true, "the conversation is supervised: no record");

  // The reader switches it off, and the write dies: refused, starved behind the page's streams, or
  // answered by a runtime that restarted under it.
  answers.push(refused(500, "disk on fire"), served(1));
  assert.equal(await hook.result.toggle(), false);
  await settle(hook);

  assert.equal(hook.result.enabled, true, "the dot shows what the supervisor will read, not what this tab asked for");
  assert.equal(hook.result.saving, false);
  assert.equal(hook.result.failed, true, "and says the flip did not reach the app");
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "POST", "GET"], "the truth is re-read after the failed write");
});

test("a flip that lands clears the failure of the flip before it", async () => {
  answers.push(served(1));
  const hook = render();
  await settle(hook);

  answers.push(refused(403, "request-denied"), served(1));
  assert.equal(await hook.result.toggle(), false);
  await settle(hook);
  assert.equal(hook.result.failed, true);

  // The reader clicks again and the app answers: the dot is settled and stops saying anything broke.
  answers.push(served(2, false));
  assert.equal(await hook.result.toggle(), true);
  await settle(hook);
  assert.equal(hook.result.failed, false);
  assert.equal(hook.result.enabled, false, "and the conversation is now muted, in the server as in the dot");
});

test("a hook with no conversation flips the standing choice for the conversation about to start", async () => {
  // The new-session page: the reader is there, the dot is there, and no id exists yet. The click answers
  // locally — this is the choice `hooks/useAgentSession.ts` carries to `/api/agent/new`, which writes the
  // real record with the id — so the dot is never inert and never claims a write it did not make.
  answers.push(served(1));
  const hook = render(null);
  await settle(hook);
  assert.equal(hook.result.enabled, true, "the standing choice is on until a reader switches it off");
  assert.equal(hook.result.synced, true, "a local answer is settled at once, so the dot paints real ink, never the neutral 'reading' ink");
  assert.equal(hook.result.on, true, "and the ink is the choice, not a default behind a pending read");
  assert.equal(hook.result.saving, false, "there is no write to wait for");

  assert.equal(await hook.result.toggle(), false, "the click answers with the new choice");
  hook.flush();
  assert.equal(hook.result.enabled, false, "the dot moves with the click");
  assert.equal(hook.result.failed, false);

  assert.equal(await hook.result.toggle(), true, "and a second click switches it back");
  hook.flush();
  assert.equal(hook.result.enabled, true);
  assert.equal(requests.filter(({ method }) => method === "POST").length, 0, "nothing is written for an id that does not exist");
});

test("a click before the server's state has landed flips to on, not off", async () => {
  // The first read fails, so the page holds the empty state — and the empty state says every
  // conversation is on. The dot therefore shows off (`on` is the record **and** the server's answer),
  // which is what the reader clicked.
  answers.push(refused(500, "internal"));
  const hook = render();
  await settle(hook);
  assert.equal(hook.result.synced, false, "the dot is not settled: the record was never read");
  assert.equal(hook.result.enabled, true, "the empty state alone still reads as on");
  assert.equal(hook.result.on, false, "so what the reader sees is off");

  answers.push(served(2));
  assert.equal(await hook.result.toggle(), true);
  await settle(hook);
  assert.deepEqual(requests[1], { method: "POST", body: { action: "set-supervisor", ids: [SESSION], supervisor: true } },
    "the flip is the one the reader asked for, not the mute the empty state would have chosen for it");
});
