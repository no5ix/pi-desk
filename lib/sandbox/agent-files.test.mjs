// Unit tests for the runtime's broker-copy consumer (lib/sandbox/agent-files.ts).
//
// The runtime reads owner-only copies materialized by the trusted host launcher;
// it does not rewrite them from an in-memory snapshot on every ModelRuntime
// creation. This keeps credential handoff deterministic and leaves broker-copy
// ownership with the host. These tests pin the consumer contract:
//   - the runtime READS the host copy and never rewrites it,
//   - an unsandboxed dev/test process with an in-memory snapshot can materialize
//     a missing copy for its standalone development path.
//
// These are pure unit tests (no sandbox-exec): live macOS enforcement of the
// per-session boundary is proven by lib/sandbox/session-executor.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BROKER_SUBDIR,
  materializeBrokeredFile,
  existingBrokeredFile,
  brokeredMcpConfigDir,
} from './agent-files.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-agent-files-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let dirSeq = 0;
function freshAgentDir() {
  const dir = path.join(TMP, 'agent-' + ++dirSeq);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function withSnapshot(snapshot, fn) {
  const previous = globalThis.__piDeskBrokeredAgentFiles;
  globalThis.__piDeskBrokeredAgentFiles = snapshot;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete globalThis.__piDeskBrokeredAgentFiles;
    else globalThis.__piDeskBrokeredAgentFiles = previous;
  }
}

function withSessionSandbox(fn) {
  const previous = process.env.PI_DESK_SESSION_SANDBOX_ACTIVE;
  process.env.PI_DESK_SESSION_SANDBOX_ACTIVE = '1';
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.PI_DESK_SESSION_SANDBOX_ACTIVE;
    else process.env.PI_DESK_SESSION_SANDBOX_ACTIVE = previous;
  }
}

test("broker copy directory matches the trusted launcher's pi-web/sandbox-broker path", () => {
  assert.equal(BROKER_SUBDIR, path.join('pi-web', 'sandbox-broker'));
});

test('the worker consumes the host-materialized copy and never rewrites it', () => {
  // This is the exact shape of the EPERM: an existing broker file that the worker
  // used to reopen for writing on every ModelRuntime creation.
  const agentDir = freshAgentDir();
  const brokerDir = path.join(agentDir, BROKER_SUBDIR);
  fs.mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  const authPath = path.join(brokerDir, 'auth.json');
  fs.writeFileSync(authPath, JSON.stringify({ from: 'host-launcher' }), { mode: 0o600 });
  const result = withSnapshot({ auth_json: { from: 'in-memory-snapshot' } }, () => materializeBrokeredFile(agentDir, 'auth_json'));
  assert.equal(result, authPath, 'the host copy is returned as the credential path');
  assert.deepEqual(JSON.parse(fs.readFileSync(authPath, 'utf8')), { from: 'host-launcher' }, 'the copy is NOT rewritten: the worker never opens it for writing');
});

test('per-session Seatbelt: a missing broker copy is a refusal, never a worker-side write', () => {
  const agentDir = freshAgentDir();
  const result = withSessionSandbox(() => withSnapshot({ auth_json: { anthropic: { type: 'api_key', key: 'sk' } } }, () => materializeBrokeredFile(agentDir, 'auth_json')));
  assert.equal(result, null, 'no host copy under the per-session Seatbelt => null (fail closed, the caller refuses to start)');
  assert.equal(fs.existsSync(path.join(agentDir, BROKER_SUBDIR, 'auth.json')), false, 'the worker created nothing in the broker directory');
});

test('per-session Seatbelt: the present host copy loads for every brokered key', () => {
  // New-session initialization loads auth_json + models_json; the MCP config reader
  // loads mcp_json. All four copies exist because the host writes every key (absent
  // snapshot keys become explicit empty files), so none of these reads falls back to
  // the OS-denied real agent-dir file.
  const agentDir = freshAgentDir();
  const brokerDir = path.join(agentDir, BROKER_SUBDIR);
  fs.mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(brokerDir, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: 'sk' } }));
  fs.writeFileSync(path.join(brokerDir, 'models.json'), JSON.stringify({ providers: {} }));
  fs.writeFileSync(path.join(brokerDir, 'mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'x' } } }));
  fs.writeFileSync(path.join(brokerDir, 'mcp-auth.json'), JSON.stringify({}));
  withSessionSandbox(() => withSnapshot({ auth_json: { anthropic: { type: 'api_key', key: 'sk' } } }, () => {
    assert.ok(materializeBrokeredFile(agentDir, 'auth_json'), 'auth_json loads');
    assert.ok(materializeBrokeredFile(agentDir, 'models_json'), 'models_json loads');
    assert.equal(brokeredMcpConfigDir(agentDir), brokerDir, 'the MCP loader is aimed at the broker directory');
    assert.equal(existingBrokeredFile(agentDir, 'mcp_auth_json'), path.join(brokerDir, 'mcp-auth.json'));
  }));
});

test('unsandboxed with a snapshot: the copy is materialized when absent (dev/test path)', () => {
  const agentDir = freshAgentDir();
  const result = withSnapshot({ auth_json: { anthropic: { type: 'api_key', key: 'sk-dev' } } }, () => materializeBrokeredFile(agentDir, 'auth_json'));
  assert.ok(result, 'the copy is written when this process may write');
  assert.deepEqual(JSON.parse(fs.readFileSync(result, 'utf8')), { anthropic: { type: 'api_key', key: 'sk-dev' } });
  assert.equal(fs.statSync(result).mode & 0o777, 0o600, 'credential copies are owner-only');
  // An absent snapshot key is still an explicit empty file (never a fallback to the real file).
  const empty = withSnapshot({ auth_json: {} }, () => materializeBrokeredFile(agentDir, 'mcp_json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(empty, 'utf8')), {});
});

test('no snapshot: null for every key (callers fall back to the real files)', () => {
  const agentDir = freshAgentDir();
  const previous = globalThis.__piDeskBrokeredAgentFiles;
  delete globalThis.__piDeskBrokeredAgentFiles;
  try {
    assert.equal(materializeBrokeredFile(agentDir, 'auth_json'), null);
    assert.equal(materializeBrokeredFile(agentDir, 'mcp_json'), null);
    assert.equal(brokeredMcpConfigDir(agentDir), agentDir, 'an unsandboxed process keeps the real agent dir');
  } finally {
    if (previous !== undefined) globalThis.__piDeskBrokeredAgentFiles = previous;
  }
});
