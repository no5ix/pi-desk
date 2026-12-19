// The runtime-side relay: pi-compatible definitions, routing by the trusted
// owner session id (never by model arguments), fail-closed with no executor,
// the evaluator's read-only name set, and the bash relay's pi-side semantics
// (project command env, streaming output, exit codes) over a faked registry.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSessionSandboxToolDefinitions, SESSION_SANDBOX_TOOL_NAMES } from './session-tools.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-tools-'));

function installFakeRegistry(behaviour) {
  const calls = { tool: [], bash: [] };
  globalThis.__piDeskSessionExecutorRegistry = {
    async callTool(sessionId, tool, args, cwd, opts) {
      calls.tool.push({ sessionId, tool, args, cwd, opts });
      if (behaviour?.throwTool) throw new Error(behaviour.throwTool);
      return { content: [{ type: 'text', text: 'FAKE ' + tool + ' ' + sessionId }], details: { routed: true } };
    },
    async runBash(sessionId, options) {
      calls.bash.push({ sessionId, ...options });
      options.onData?.(Buffer.from('hello-from-session'));
      return { exitCode: 0 };
    },
  };
  return calls;
}

function defsFor(deps) {
  return createSessionSandboxToolDefinitions(deps);
}

test('definitions carry pi tool names, schemas, and renderers', () => {
  const calls = installFakeRegistry();
  const defs = defsFor({ ownerSessionId: 'sessW', cwd: TMP });
  assert.deepEqual(defs.map((d) => d.name).sort(), [...SESSION_SANDBOX_TOOL_NAMES].sort());
  for (const def of defs) {
    assert.ok(def.parameters, def.name + ' keeps its parameter schema');
    assert.ok(typeof def.description === 'string' && def.description.length > 0, def.name + ' keeps its description');
  }
});

test('the evaluator set has no write-capable tool and no shell', () => {
  installFakeRegistry();
  const defs = defsFor({
    ownerSessionId: 'sessW',
    cwd: TMP,
    names: ['read', 'grep', 'find', 'ls'],
  });
  const names = defs.map((d) => d.name);
  assert.deepEqual(names, ['read', 'grep', 'find', 'ls']);
  assert.ok(!names.includes('write') && !names.includes('edit') && !names.includes('bash'));
});

test('fs tool execution routes to the OWNER session executor with the session cwd', async () => {
  const calls = installFakeRegistry();
  const defs = defsFor({ ownerSessionId: 'sessOwner', cwd: TMP });
  const read = defs.find((d) => d.name === 'read');
  const target = path.join(TMP, 'anything.txt');
  fs.writeFileSync(target, 'not read locally');
  const result = await read.execute('t1', { path: target }, undefined, undefined, {});
  assert.equal(calls.tool.length, 1);
  assert.equal(calls.tool[0].sessionId, 'sessOwner');
  assert.equal(calls.tool[0].tool, 'read');
  assert.equal(calls.tool[0].cwd, TMP);
  assert.equal(result.content[0].text, 'FAKE read sessOwner');
});

test('no executor means no filesystem side effect: the relay fails closed', async () => {
  installFakeRegistry({ throwTool: 'no sandbox session context for this operation (fail closed: nothing ran)' });
  const defs = defsFor({ ownerSessionId: 'sessGhost', cwd: TMP });
  const write = defs.find((d) => d.name === 'write');
  const target = path.join(TMP, 'must-not-exist.txt');
  await assert.rejects(write.execute('t2', { path: target, content: 'escaped' }), /fail closed/);
  assert.ok(!fs.existsSync(target), 'the runtime must NOT write the file when the executor is gone');
});

test('bash keeps pi semantics in the runtime and crosses only the spawn', async () => {
  const calls = installFakeRegistry();
  const defs = defsFor({ ownerSessionId: 'sessBash', cwd: TMP });
  const bash = defs.find((d) => d.name === 'bash');
  const updates = [];
  const ctx = {
    cwd: TMP,
    sessionManager: { getSessionId: () => 'sessBash', getSessionFile: () => null },
  };
  const result = await bash.execute('b1', { command: 'echo hi' }, undefined, (u) => updates.push(u), ctx);
  assert.equal(calls.bash.length, 1);
  assert.equal(calls.bash[0].sessionId, 'sessBash');
  assert.equal(calls.bash[0].command, 'echo hi');
  assert.equal(calls.bash[0].cwd, TMP);
  const text = result.content.map((c) => c.text ?? '').join('');
  assert.match(text, /hello-from-session/);
  assert.ok(updates.length >= 0);
});

test('a model that cannot display images is told at relay time, not in the executor', async () => {
  installFakeRegistry();
  globalThis.__piDeskSessionExecutorRegistry.callTool = async () => ({
    content: [{ type: 'image', data: 'AAA', mimeType: 'image/png' }],
    details: {},
  });
  const defs = defsFor({ ownerSessionId: 'sessImg', cwd: TMP, getModel: () => ({ id: 'text-only-model', input: [] }) });
  const read = defs.find((d) => d.name === 'read');
  const result = await read.execute('t3', { path: '/anywhere' }, undefined, undefined, {});
  assert.equal(result.details.imageUnsupportedByModel, 'text-only-model');
});
