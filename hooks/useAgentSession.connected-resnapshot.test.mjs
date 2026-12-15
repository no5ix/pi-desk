import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import ts from 'typescript';

// The composer-queue test file runs named callbacks of useAgentSession.ts in a sandbox with
// stubs; this file uses the same harness for the `connected` frame of the event reducer.
const source = ts.createSourceFile('useAgentSession.ts', readFileSync(new URL('./useAgentSession.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
function reducer(overrides = {}) {
  let node;
  const find = candidate => {
    if (ts.isVariableDeclaration(candidate) && candidate.name.getText(source) === 'handleAgentEvent') node = candidate.initializer.arguments[0];
    ts.forEachChild(candidate, find);
  };
  find(source); assert.ok(node);
  const env = {
    Error, TypeError,
    sessionIdRef: { current: 'session-a' }, sessionGenerationRef: { current: 1 },
    dispatch() {},
    toolUpdateStatesRef: { current: new Map() },
    setExtensionDialogs() {}, setExtensionCustomUis() {},
    retainExtensionUiRequests: (queue) => queue,
    cancelEventStreamGrace() {},
    sdkAgentActiveRef: { current: false },
    agentRunningRef: { current: false },
    setAgentRunning() {},
    setAgentPhase() {},
    loadSession: async () => null,
    isAgentProgressEvent: (event) => event?.type === 'message_update',
    runStallRef: { current: null }, setRunStall() {},
    ...overrides,
  };
  return { env, run: new Script(ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText).runInNewContext(env) };
}

// A stream answers only from its subscribe point on, and to a mid-run reconnect the server
// replays dialogs and running tools, never transcript rows. A steering prompt delivered while
// this view's stream was closed is therefore invisible until a reload - the report this pins:
// the model answers the steer live, the steer sits in the tray, the transcript shows nothing.
// The connected frame is the only witness of the reconnect, so it re-reads the full snapshot
// from the routes (the stream_gap repair) - transcript window AND queued state.
test('a connected frame on a streaming run re-reads the snapshot with state', async () => {
  const loads = [];
  const { env, run } = reducer({
    loadSession: async (sid, showLoading, includeState) => { loads.push({ sid, showLoading, includeState }); return null; },
  });
  run({ type: 'connected', isStreaming: true });
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(loads, [{ sid: 'session-a', showLoading: false, includeState: true }],
    'the reconnect re-reads the hole-free window quietly, with queued state for the tray');
  assert.equal(env.agentRunningRef.current, true, 'the run stays marked active as before');
});

test('a connected frame on an idle stream reads nothing', async () => {
  const loads = [];
  const { run } = reducer({
    loadSession: async (sid, showLoading, includeState) => { loads.push({ sid, showLoading, includeState }); return null; },
  });
  run({ type: 'connected', isStreaming: false });
  run({ type: 'connected' });
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(loads, [], 'an idle open has no gap to fill; the page load already read the session');
});

// Same reconnect, same hole: without the re-read the steering tray keeps the injected steer,
// because the drained queue_update was lost while the stream was closed. The includeState read
// above merges the queued truth in (loadSession's state step), which is why includeState is
// asserted, not just the load.
test('the re-snapshot survives a session switch between frames', async () => {
  const loads = [];
  const sessionIdRef = { current: 'session-a' };
  const { run } = reducer({
    sessionIdRef,
    loadSession: async (sid, showLoading, includeState) => { loads.push({ sid, showLoading, includeState }); return null; },
  });
  run({ type: 'connected', isStreaming: true });
  sessionIdRef.current = 'session-b';
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(loads, [{ sid: 'session-a', showLoading: false, includeState: true }]);
});
