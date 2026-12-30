// The runtime-side relay: pi-compatible definitions, routing by the trusted
// owner session id (never by model arguments), fail-closed with no executor,
// the evaluator's read-only name set, and the bash relay's pi-side semantics
// (project command env, streaming output, exit codes) over a faked registry.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createUnsandboxedBuiltinApiDefinitions, createSessionSandboxToolDefinitions, SESSION_SANDBOX_TOOL_NAMES } from './session-tools.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-tools-'));
const EXTERNAL = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-tools-external-'));

function installFakeRegistry(behaviour) {
  const calls = { tool: [], bash: [], approved: [] };
  const sessionRecords = new Map();
  globalThis.__piDeskSessionExecutorRegistry = {
    getSession(sessionId) {
      if (typeof behaviour?.getSession === 'function') return behaviour.getSession(sessionId);
      if (!sessionRecords.has(sessionId)) sessionRecords.set(sessionId, { sessionId });
      return sessionRecords.get(sessionId);
    },
    async callTool(sessionId, tool, args, cwd, opts) {
      calls.tool.push({ sessionId, tool, args, cwd, opts });
      if (behaviour?.throwTool) throw new Error(behaviour.throwTool);
      return behaviour?.toolResult ?? { content: [{ type: 'text', text: 'FAKE ' + tool + ' ' + sessionId }], details: { routed: true } };
    },
    async runBash(sessionId, options) {
      calls.bash.push({ sessionId, ...options });
      options.onData?.(Buffer.from('hello-from-session'));
      return { exitCode: 0 };
    },
    getSessionWritableRoots(sessionId) {
      if (typeof behaviour?.getSessionWritableRoots === 'function') {
        return behaviour.getSessionWritableRoots(sessionId);
      }
      return [TMP];
    },
    foreignRootsFor() {
      return behaviour?.foreignRoots ?? [];
    },
    async runApprovedBash(sessionId, options) {
      calls.approved.push({ sessionId, ...options });
      options.onData?.(Buffer.from('hello-from-approved'));
      return { exitCode: 0 };
    },
  };
  return calls;
}

function defsFor(deps) {
  return createSessionSandboxToolDefinitions(deps);
}

test('definitions carry pi tool names, schemas, and renderers', () => {
  installFakeRegistry();
  const defs = defsFor({ ownerSessionId: 'sessW', cwd: TMP });
  assert.deepEqual(defs.map((d) => d.name).sort(), [...SESSION_SANDBOX_TOOL_NAMES].sort());
  for (const def of defs) {
    assert.ok(def.parameters, def.name + ' keeps its parameter schema');
    assert.ok(typeof def.description === 'string' && def.description.length > 0, def.name + ' keeps its description');
    assert.doesNotMatch(def.description, /Sandbox-first execution and temporary output/,
      "the shared policy belongs in the system prompt, not repeated in every tool schema");
  }
});

test('tool descriptions keep their operation-specific guidance without repeating the global policy', () => {
  installFakeRegistry();
  const defs = defsFor({ ownerSessionId: 'sessDescriptions', cwd: TMP });
  assert.equal(defs.length, SESSION_SANDBOX_TOOL_NAMES.length);
  assert.ok(defs.every((def) => !def.description.includes('Sandbox-first execution and temporary output')));
  assert.match(defs.find((def) => def.name === 'bash').description, /this session's Seatbelt sandbox/);
});

test('host capabilities are registered as built-in unsandboxed APIs', () => {
  installFakeRegistry();
  const defs = createUnsandboxedBuiltinApiDefinitions({ ownerSessionId: 'sessHostTools', cwd: TMP });
  assert.deepEqual(defs.map((d) => d.name), ['bash', 'write', 'edit']);
  assert.ok(defs.every((d) => typeof d.execute === 'function'));
  assert.match(defs.find((d) => d.name === 'bash').description, /outside this session's Seatbelt sandbox/);
});

test('registered host APIs require Sentinel approval when Sentinel is enabled', async () => {
  installFakeRegistry();
  const requests = [];
  const requestSentinelApproval = async (request) => {
    requests.push(request);
    return { decision: 'deny', reason: 'Sentinel denied the host operation', requestId: 'host-denied-1' };
  };
  const defs = createUnsandboxedBuiltinApiDefinitions({
    ownerSessionId: 'sessHostSentinel',
    cwd: TMP,
    requestSentinelApproval,
  });
  const target = path.join(EXTERNAL, 'sentinel-host-write-denied.txt');
  const write = defs.find((definition) => definition.name === 'write');
  await assert.rejects(
    write.execute('host-write-denied', { path: target, content: 'must not be written' }),
    /Sentinel denied the host operation/,
  );
  assert.equal(fs.existsSync(target), false);
  assert.equal(requests[0].executionBoundary, 'host-approved-file-operation');
  assert.deepEqual(requests[0].operation, {
    kind: 'file.write',
    path: path.join(fs.realpathSync(EXTERNAL), path.basename(target)),
    content: 'must not be written',
  });

  const bash = defs.find((definition) => definition.name === 'bash');
  const command = `touch ${JSON.stringify(path.join(EXTERNAL, 'sentinel-host-bash-denied.txt'))}`;
  await assert.rejects(
    bash.execute('host-bash-denied', { command }, undefined, () => {}, {
      cwd: TMP,
      sessionManager: { getSessionId: () => 'sessHostSentinel', getSessionFile: () => null },
    }),
    /Sentinel denied the host operation/,
  );
  assert.equal(fs.existsSync(path.join(EXTERNAL, 'sentinel-host-bash-denied.txt')), false);
  assert.equal(requests[1].executionBoundary, 'unsandboxed-approved');
});

test('a Sentinel-approved registered host write executes only the reviewed payload', async () => {
  installFakeRegistry();
  const target = path.join(EXTERNAL, 'sentinel-host-write-approved.txt');
  const reviewed = [];
  const defs = createUnsandboxedBuiltinApiDefinitions({
    ownerSessionId: 'sessHostSentinelApproved',
    cwd: TMP,
    requestSentinelApproval: async (request) => {
      reviewed.push(request.operation);
      return { decision: 'approve', reason: 'approved exact file operation', requestId: 'host-write-approved-1' };
    },
  });
  const write = defs.find((definition) => definition.name === 'write');
  const content = 'reviewed host content';
  await write.execute('host-write-approved', { path: target, content });
  assert.deepEqual(reviewed, [{
    kind: 'file.write',
    path: path.join(fs.realpathSync(EXTERNAL), path.basename(target)),
    content,
  }]);
  assert.equal(fs.readFileSync(target, 'utf8'), content);
  fs.unlinkSync(target);
});

test('host Bash refuses approval when the owning session writable roots change during review', async () => {
  let roots = [TMP];
  installFakeRegistry({ getSessionWritableRoots: () => roots });
  const target = path.join(EXTERNAL, 'host-bash-stale-roots.txt');
  const defs = createUnsandboxedBuiltinApiDefinitions({
    ownerSessionId: 'sessHostBashStaleRoots',
    cwd: TMP,
    requestSentinelApproval: async () => {
      roots = [TMP, EXTERNAL];
      return { decision: 'approve', reason: 'reviewed before roots changed', requestId: 'host-bash-stale-roots-1' };
    },
  });
  const bash = defs.find((definition) => definition.name === 'bash');
  const command = `touch ${JSON.stringify(target)}`;
  await assert.rejects(
    bash.execute('host-bash-stale-roots', { command }, undefined, () => {}, {
      cwd: TMP,
      sessionManager: { getSessionId: () => 'sessHostBashStaleRoots', getSessionFile: () => null },
    }),
    /writable roots changed during Sentinel review/,
  );
  assert.equal(fs.existsSync(target), false);
});

test('no-Sentinel external writes stay on the sandbox executor unless the run_unsandboxed invokes the explicit host API', async () => {
  const calls = installFakeRegistry();
  const defs = defsFor({ ownerSessionId: 'sessExternalNoSentinel', cwd: TMP });
  const write = defs.find((d) => d.name === 'write');
  const target = path.join(EXTERNAL, 'sandbox-only.txt');
  const result = await write.execute('w-no-sentinel', { path: target, content: 'sandbox request' }, undefined, undefined, { cwd: TMP });
  assert.equal(calls.tool.length, 1);
  assert.equal(calls.tool[0].tool, 'write');
  assert.equal(calls.tool[0].args.path, target);
  assert.equal(calls.approved.length, 0);
  assert.match(result.content[0].text, /FAKE write/);
});

test('explicit host write and edit can mutate the owning session workspace after Sentinel approval', async () => {
  installFakeRegistry({ getSessionWritableRoots: () => [TMP] });
  const approvalRequests = [];
  const defs = createUnsandboxedBuiltinApiDefinitions({
    ownerSessionId: 'sessHostProjectBoundary',
    cwd: TMP,
    requestSentinelApproval: async (request) => {
      approvalRequests.push(request);
      return { decision: 'approve', reason: 'explicit host-side operation approved', requestId: 'host-project-review' };
    },
  });
  const write = defs.find((definition) => definition.name === 'write');
  const edit = defs.find((definition) => definition.name === 'edit');
  const writeTarget = path.join(TMP, 'host-write-approved.txt');
  const editTarget = path.join(TMP, 'host-edit-approved.txt');
  fs.writeFileSync(editTarget, 'before\n');

  await write.execute('host-project-write', { path: writeTarget, content: 'host write' });
  await edit.execute('host-project-edit', {
    path: editTarget,
    edits: [{ oldText: 'before', newText: 'after' }],
  });

  assert.equal(fs.readFileSync(writeTarget, 'utf8'), 'host write');
  assert.equal(fs.readFileSync(editTarget, 'utf8'), 'after\n');
  assert.equal(approvalRequests.length, 2);
  assert.deepEqual(approvalRequests.map((request) => request.operation.kind), ['file.write', 'file.edit']);
  assert.ok(approvalRequests.every((request) => request.executionBoundary === 'host-approved-file-operation'));
  fs.unlinkSync(writeTarget);
  fs.unlinkSync(editTarget);
});

test('explicit write performs an external mutation only after host-path validation', async () => {
  installFakeRegistry();
  const defs = createUnsandboxedBuiltinApiDefinitions({ ownerSessionId: 'sessHostWrite', cwd: TMP });
  const write = defs.find((d) => d.name === 'write');
  const target = path.join(EXTERNAL, 'explicit-host-write.txt');
  const content = 'deliberate host capability';
  await write.execute('host-write-1', { path: target, content }, undefined, undefined, { cwd: TMP });
  assert.equal(fs.readFileSync(target, 'utf8'), content);
  fs.unlinkSync(target);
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

test('the relay preserves an SDK isError result instead of making it look successful', async () => {
  installFakeRegistry({
    toolResult: {
      content: [{ type: 'text', text: 'write rejected' }],
      isError: true,
    },
  });
  const defs = defsFor({ ownerSessionId: 'sessToolError', cwd: TMP });
  const read = defs.find((d) => d.name === 'read');
  const result = await read.execute('t-error', { path: path.join(TMP, 'missing.txt') }, undefined, undefined, {});
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'write rejected');
});

test('no executor means no filesystem side effect: the relay fails closed', async () => {
  installFakeRegistry({ throwTool: 'no sandbox session context for this operation (fail closed: nothing ran)' });
  const defs = defsFor({ ownerSessionId: 'sessGhost', cwd: TMP });
  const write = defs.find((d) => d.name === 'write');
  const target = path.join(TMP, 'must-not-exist.txt');
  await assert.rejects(write.execute('t2', { path: target, content: 'escaped' }), /fail closed/);
  assert.ok(!fs.existsSync(target), 'the runtime must NOT write the file when the executor is gone');
});

test('an external write requires Sentinel and executes the exact approved Pi file operation on the host', async () => {
  const calls = installFakeRegistry();
  const approvals = [];
  const defs = defsFor({
    ownerSessionId: 'sessExternalWrite',
    cwd: TMP,
    requestSentinelApproval: async (request) => {
      approvals.push(request);
      return { decision: 'approve', reason: 'in scope', requestId: 'file-write-1' };
    },
  });
  const write = defs.find((d) => d.name === 'write');
  const target = path.join(EXTERNAL, 'approved-write.txt');
  const content = 'approved exact payload';
  const result = await write.execute('w1', { path: target, content }, undefined, undefined, { cwd: TMP });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].operation.kind, 'file.write');
  assert.equal(approvals[0].operation.path, path.join(fs.realpathSync(EXTERNAL), 'approved-write.txt'));
  assert.equal(approvals[0].operation.content, content);
  assert.equal(fs.readFileSync(target, 'utf8'), content);
  assert.equal(calls.tool.length, 0, 'approved external writes must not be retried inside Seatbelt');
  assert.match(result.content[0].text, /Successfully wrote/);
});

test('a denied external write performs no host or executor filesystem operation', async () => {
  const calls = installFakeRegistry();
  const defs = defsFor({
    ownerSessionId: 'sessDeniedWrite',
    cwd: TMP,
    requestSentinelApproval: async () => ({ decision: 'deny', reason: 'not justified', requestId: 'file-write-2' }),
  });
  const write = defs.find((d) => d.name === 'write');
  const target = path.join(EXTERNAL, 'denied-write.txt');
  await assert.rejects(write.execute('w2', { path: target, content: 'must not appear' }), /not justified/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(calls.tool.length, 0);
});

test('an external edit requires Sentinel and preserves Pi exact-text edit semantics', async () => {
  const calls = installFakeRegistry();
  const approvals = [];
  const target = path.join(EXTERNAL, 'approved-edit.txt');
  fs.writeFileSync(target, 'before\n');
  const defs = defsFor({
    ownerSessionId: 'sessExternalEdit',
    cwd: TMP,
    requestSentinelApproval: async (request) => {
      approvals.push(request);
      return { decision: 'approve', reason: 'in scope', requestId: 'file-edit-1' };
    },
  });
  const edit = defs.find((d) => d.name === 'edit');
  const result = await edit.execute('e1', {
    path: target,
    edits: [{ oldText: 'before', newText: 'after' }],
  }, undefined, undefined, { cwd: TMP });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].operation.kind, 'file.edit');
  assert.equal(approvals[0].operation.path, fs.realpathSync(target));
  assert.equal(approvals[0].operation.edits[0].oldText, 'before');
  assert.equal(fs.readFileSync(target, 'utf8'), 'after\n');
  assert.equal(calls.tool.length, 0);
  assert.match(result.content[0].text, /Successfully replaced/);
});

test('an external edit executes the exact payload that Sentinel reviewed even if input mutates while approval is pending', async () => {
  installFakeRegistry();
  const target = path.join(EXTERNAL, 'immutable-approved-edit.txt');
  fs.writeFileSync(target, 'before\n');
  let reviewed;
  const defs = defsFor({
    ownerSessionId: 'sessImmutableEdit',
    cwd: TMP,
    requestSentinelApproval: async (request) => {
      reviewed = request.operation.edits[0].newText;
      // Simulate an argument mutation while the asynchronous reviewer is pending.
      params.edits[0].newText = 'unreviewed';
      return { decision: 'approve', reason: 'in scope', requestId: 'file-edit-immutable' };
    },
  });
  const edit = defs.find((d) => d.name === 'edit');
  const params = { path: target, edits: [{ oldText: 'before', newText: 'reviewed' }] };
  await edit.execute('e-immutable', params);
  assert.equal(reviewed, 'reviewed');
  assert.equal(fs.readFileSync(target, 'utf8'), 'reviewed\n');
});

test('an external file approval is invalidated if its owning session exits during review', async () => {
  let activeRecord = { sessionId: 'sessExitedDuringReview' };
  // The guard reads the LIVE registry - the same source the production relay uses -
  // so the fake's getSession answers the ownership checks, including the re-check
  // after Sentinel review.
  installFakeRegistry({ getSession: () => activeRecord });
  const target = path.join(EXTERNAL, 'stale-session-approval.txt');
  const defs = defsFor({
    ownerSessionId: 'sessExitedDuringReview',
    cwd: TMP,
    requestSentinelApproval: async () => {
      activeRecord = null;
      return { decision: 'approve', reason: 'session exited during review', requestId: 'stale-session' };
    },
  });
  const write = defs.find((d) => d.name === 'write');
  await assert.rejects(
    write.execute('w-stale-session', { path: target, content: 'must not be written' }),
    /owning session changed during Sentinel review/,
  );
  assert.equal(fs.existsSync(target), false);
});

test('external file mutations cannot target another live session workspace', async () => {
  let approvals = 0;
  // Ownership is registry state (registry.foreignRootsFor), never a tool dependency,
  // so the fake registry carries the foreign root.
  installFakeRegistry({ foreignRoots: [EXTERNAL] });
  const defs = defsFor({
    ownerSessionId: 'sessForeignWorkspace',
    cwd: TMP,
    requestSentinelApproval: async () => {
      approvals += 1;
      return { decision: 'approve', reason: 'must not override ownership', requestId: 'foreign-root' };
    },
  });
  const write = defs.find((d) => d.name === 'write');
  await assert.rejects(
    write.execute('w-foreign', { path: path.join(EXTERNAL, 'other-session.txt'), content: 'blocked' }),
    /another live session's workspace/,
  );
  assert.equal(approvals, 0);
});

test('hard-denied external file paths cannot be overridden by Sentinel, including case aliases', async () => {
  let approvals = 0;
  const defs = defsFor({
    ownerSessionId: 'sessHardDeniedWrite',
    cwd: TMP,
    requestSentinelApproval: async () => {
      approvals += 1;
      return { decision: 'approve', reason: 'should not be reached', requestId: 'file-write-3' };
    },
  });
  const write = defs.find((d) => d.name === 'write');
  for (const filename of ['.env', '.ENV', 'private.PEM', 'private.KEY']) {
    await assert.rejects(
      write.execute('w3-' + filename, { path: path.join(EXTERNAL, filename), content: 'SECRET=value' }),
      /file mutation is blocked/,
    );
  }
  assert.equal(approvals, 0);
});

test('external host writes reject hard-linked files to prevent path aliases', async () => {
  installFakeRegistry();
  const source = path.join(EXTERNAL, 'credential-source.txt');
  const alias = path.join(EXTERNAL, 'ordinary-looking-alias.txt');
  fs.writeFileSync(source, 'do not mutate');
  fs.linkSync(source, alias);
  let approvals = 0;
  const defs = defsFor({
    ownerSessionId: 'sessHardLink',
    cwd: TMP,
    requestSentinelApproval: async () => {
      approvals += 1;
      return { decision: 'approve', reason: 'must not be reached', requestId: 'hard-link' };
    },
  });
  const write = defs.find((d) => d.name === 'write');
  await assert.rejects(
    write.execute('w-hard-link', { path: alias, content: 'overwritten' }),
    /hard-linked files are not eligible/,
  );
  assert.equal(fs.readFileSync(source, 'utf8'), 'do not mutate');
  assert.equal(approvals, 0);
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

test('Sentinel-approved Bash crosses the spawn once, bound to the approval request id', async () => {
  const calls = installFakeRegistry();
  const approvals = [];
  const defs = defsFor({
    ownerSessionId: 'sessSentinel',
    cwd: TMP,
    requestSentinelApproval: async (request) => {
      approvals.push(request);
      return { decision: 'approve', reason: 'in scope', requestId: 'req-42' };
    },
  });
  const bash = defs.find((d) => d.name === 'bash');
  const command = 'touch /outside-of-the-session/target.txt';
  const result = await bash.execute('b2', { command }, undefined, () => {}, {
    cwd: TMP,
    sessionManager: { getSessionId: () => 'sessSentinel', getSessionFile: () => null },
  });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].command, command);
  assert.equal(approvals[0].cwd, TMP);
  assert.equal(approvals[0].analysis.requiresSentinel, true);
  assert.equal(calls.bash.length, 0, 'an approved command must not take the sandboxed runBash path');
  assert.equal(calls.approved.length, 1, 'the approved invocation runs exactly once');
  assert.equal(calls.approved[0].sessionId, 'sessSentinel');
  assert.equal(calls.approved[0].command, command);
  assert.equal(calls.approved[0].cwd, TMP);
  assert.equal(calls.approved[0].requestId, 'req-42');
  const text = result.content.map((c) => c.text ?? '').join('');
  assert.match(text, /hello-from-approved/);
});

test('a session Bash approval cannot outlive its owning session record', async () => {
  let ownerRecord = {};
  const calls = installFakeRegistry({ getSession: () => ownerRecord });
  const defs = defsFor({
    ownerSessionId: 'sessBashStale',
    cwd: TMP,
    requestSentinelApproval: async () => {
      ownerRecord = {};
      return { decision: 'approve', reason: 'review completed', requestId: 'stale-bash-approval' };
    },
  });
  const bash = defs.find((definition) => definition.name === 'bash');
  await assert.rejects(
    bash.execute('b-stale', { command: 'touch /outside-of-the-session/stale.txt' }, undefined, () => {}, {
      cwd: TMP,
      sessionManager: { getSessionId: () => 'sessBashStale', getSessionFile: () => null },
    }),
    /owning session changed during Sentinel review/,
  );
  assert.equal(calls.approved.length, 0);
  assert.equal(calls.bash.length, 0);
});

test('a Sentinel denial executes nothing', async () => {
  const calls = installFakeRegistry();
  const defs = defsFor({
    ownerSessionId: 'sessDenied',
    cwd: TMP,
    requestSentinelApproval: async () => ({ decision: 'deny', reason: 'Sentinel denied this write', requestId: 'req-43' }),
  });
  const bash = defs.find((d) => d.name === 'bash');
  await assert.rejects(
    bash.execute('b3', { command: 'touch /outside-of-the-session/denied.txt' }, undefined, () => {}, {
      cwd: TMP,
      sessionManager: { getSessionId: () => 'sessDenied', getSessionFile: () => null },
    }),
    /Sentinel denied this write/,
  );
  assert.equal(calls.approved.length, 0);
  assert.equal(calls.bash.length, 0);
});

test('without Sentinel, commands flagged by the analyzer still execute only through the session executor', async () => {
  const calls = installFakeRegistry();
  const defs = defsFor({ ownerSessionId: 'sessNoSentinel', cwd: TMP });
  const bash = defs.find((d) => d.name === 'bash');
  const command = 'touch /outside-of-the-session/none.txt';
  const result = await bash.execute('b4', { command }, undefined, () => {}, {
    cwd: TMP,
    sessionManager: { getSessionId: () => 'sessNoSentinel', getSessionFile: () => null },
  });
  assert.equal(calls.approved.length, 0);
  assert.equal(calls.bash.length, 1);
  assert.equal(calls.bash[0].sessionId, 'sessNoSentinel');
  assert.equal(calls.bash[0].command, command);
  assert.match(result.content.map((c) => c.text ?? '').join(''), /hello-from-session/);
});

test('a cancelled approval never reaches the approved spawn', async () => {
  const calls = installFakeRegistry();
  const defs = defsFor({
    ownerSessionId: 'sessCancelled',
    cwd: TMP,
    requestSentinelApproval: async () => ({ decision: 'approve', reason: 'too late', requestId: 'req-44' }),
  });
  const bash = defs.find((d) => d.name === 'bash');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    bash.execute('b5', { command: 'touch /outside-of-the-session/cancelled.txt' }, controller.signal, () => {}, {
      cwd: TMP,
      sessionManager: { getSessionId: () => 'sessCancelled', getSessionFile: () => null },
    }),
    /cancelled|aborted/i,
  );
  assert.equal(calls.approved.length, 0, 'a withdrawn request must never be executed');
});
