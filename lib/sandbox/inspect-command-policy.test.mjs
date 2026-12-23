// Grammar tests for the host-mediated process-inspection broker.
//
// Context: /bin/ps and /usr/bin/top carry private entitlements
// (com.apple.private.persona-mgmt / com.apple.system-task-ports.read), and
// macOS refuses execve of entitlement-gated binaries from ANY sandboxed
// process (measured EPERM at execve; AMFI platform policy, not a Seatbelt
// rule). The broker runs exactly those two fixed binaries on the host under
// the strict argument grammar pinned here. These tests are the security
// surface of that broker: fixed names, read-only arguments, no writes, no
// daemon, no process attach, no shell-interpretable tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INSPECT_BINARIES,
  validateInspectRequest,
} from './inspect-command-policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');

const ok = (name, args) => {
  const r = validateInspectRequest(name, args);
  assert.equal(r.ok, true, `${name} ${args.join(' ')} must be accepted: ${r.reason ?? ''}`);
  return r;
};

test('the binary table is fixed to the two OS-gated inspection binaries', () => {
  assert.deepEqual(Object.keys(INSPECT_BINARIES).sort(), ['ps', 'top']);
  assert.equal(INSPECT_BINARIES.ps.bin, '/bin/ps');
  assert.equal(INSPECT_BINARIES.top.bin, '/usr/bin/top');
  // Nothing on the wire selects the binary beyond this table.
  for (const name of ['sh', 'bash', 'zsh', 'node', 'git', '/bin/ps', '../ps', 'ps ']) {
    const r = validateInspectRequest(name, []);
    assert.equal(r.ok, false, `${JSON.stringify(name)} is not an inspect binary`);
  }
});

test('the failed session ps invocation is accepted verbatim', () => {
  const r = ok('ps', ['aux']);
  assert.deepEqual(r.argv, ['aux']);
  // The pipes of the original command are shell syntax run inside the sandbox:
  // each pipeline element is its own invocation, and only ps reaches the
  // broker. `ps aux | grep -iE "sadoyo|vorssaint" | grep -v grep` asks the
  // broker for exactly ['aux']; grep runs unsandboxed-gated (it is not
  // entitlement-gated) inside the session.
});

test('ps accepts ordinary read-only inspection forms', () => {
  ok('ps', []);
  ok('ps', ['aux']);
  ok('ps', ['auxww']);
  ok('ps', ['eww']);
  ok('ps', ['-eww']);
  ok('ps', ['-ef']);
  ok('ps', ['-axo', 'pid,ppid,command']);
  ok('ps', ['-axo', 'pid,comm=']);
  ok('ps', ['-o', 'pid,etime,command', '-p', '1']);
  ok('ps', ['-u', 'lynx']);
  ok('ps', ['-U', 'root']);
  ok('ps', ['-t', 'ttys003']);
  ok('ps', ['-p', '12,34']);
  ok('ps', ['1']);
  ok('ps', ['12', '34']);
  ok('ps', ['-l', '-p', '42']);
  // BSD/macOS ps -j is a valueless jobs-format flag. It must not consume
  // the following positional PID as though -j required a value.
  ok('ps', ['-j']);
  ok('ps', ['-j', '1']);
  ok('ps', ['-jax']);
  ok('ps', ['-o', 'pid,time,comm=']);
  // The cluster form carries a value in the cluster tail.
  ok('ps', ['-opid,comm']);
});

test('ps refuses values that are not inspection lists', () => {
  const rejects = [
    ['-o', 'pid; rm -rf /'],            // shell metacharacters in a format
    ['-o', 'pid`id`'],                  // command substitution
    ['-o', 'pid\ncomm'],                // embedded newline
    ['-o', '$(whoami)'],                // expansion
    ['-o'],                             // missing value
    ['-p', 'a;b'],                      // pid list with a shell metacharacter
    ['-u', 'a]b'],
    ['--version'],                      // GNU long options do not exist
    ['rmz'],                            // 'z' is not a ps option on macOS
    ['-Z'],                             // unknown flag
  ];
  for (const args of rejects) {
    const r = validateInspectRequest('ps', args);
    assert.equal(r.ok, false, `ps ${args.join(' ')} must be refused`);
  }
});

test('top accepts bounded read-only inspection forms', () => {
  ok('top', ['-l', '1']);
  ok('top', ['-l', '1', '-n', '1', '-F']);
  ok('top', ['-l', '1', '-n', '0']);
  ok('top', ['-l', '3', '-d', '2']);
  ok('top', ['-o', 'cpu']);
  ok('top', ['-stats', 'pid,command,cpu']);
  ok('top', ['-u', 'lynx', '-l', '1']);
  ok('top', ['-pid', '42', '-l', '1']);
  ok('top', ['-x', '-X']);
  ok('top', ['-sort', 'cpu']);
  ok('top', ['-width', '120']);
});

test('top refuses every file-writing, daemon, and process-attach surface', () => {
  const rejects = [
    ['-O', '/tmp/evil.log'],            // top's file output
    ['-l', '1', '-O', 'out.txt'],       // file output after a sample
    ['-daemon'],                        // runs as root daemon
    ['-watch', '42'],                   // attaches to a process
    ['-sample'],                        // spindump sampling
    ['-index', '1'],                    // forces a sample index
    ['-iface', 'en0'],                  // live network capture
    ['-l', '0'],                        // endless samples
    ['-l', '100000'],                   // unbounded samples
    ['-d', '3600'],                     // hour-long intervals
    ['-n', '999999999'],                // unbounded intervals
    ['-l'],                             // missing value
    ['-O'],                             // missing value
    ['pid'],                            // no positional arguments
    ['--version'],
    ['-stats', 'pid;touch /tmp/x'],     // metacharacters in stats
  ];
  for (const args of rejects) {
    const r = validateInspectRequest('top', args);
    assert.equal(r.ok, false, `top ${args.join(' ')} must be refused`);
  }
});

test('no inspect argument can carry a NUL, a newline, or run over the bounds', () => {
  assert.equal(validateInspectRequest('ps', ['aux' + String.fromCharCode(0)]).ok, false);
  assert.equal(validateInspectRequest('ps', ['aux\nrm -rf /']).ok, false);
  assert.equal(validateInspectRequest('ps', ['-o', 'x'.repeat(5000)]).ok, false);
  assert.equal(validateInspectRequest('ps', Array.from({ length: 65 }, () => '1')).ok, false);
  assert.equal(validateInspectRequest('ps', null).ok, false);
  assert.equal(validateInspectRequest('ps', ['aux', 42]).ok, false);
  assert.equal(validateInspectRequest('ps', ['']).ok, false);
});

test('accepted requests carry the fixed binary and the args verbatim', () => {
  const r = validateInspectRequest('ps', ['aux']);
  assert.equal(r.bin, '/bin/ps');
  assert.deepEqual(r.argv, ['aux']);
  const t = validateInspectRequest('top', ['-l', '1']);
  assert.equal(t.bin, '/usr/bin/top');
  assert.deepEqual(t.argv, ['-l', '1']);
});

test('the PATH shims exist, are executable, and name the fixed binaries and the broker client', () => {
  for (const [name, bin] of [['ps', '/bin/ps'], ['top', '/usr/bin/top']]) {
    const shim = path.join(REPO, 'bin', name);
    assert.ok(fs.existsSync(shim), `bin/${name} exists`);
    const mode = fs.statSync(shim).mode;
    assert.ok(mode & 0o075, `bin/${name} is executable`);
    const text = fs.readFileSync(shim, 'utf8');
    assert.ok(text.includes('inspect-command.mjs'), `bin/${name} routes to the inspect client`);
    // The non-broker fallback execs the fixed absolute binary and nothing else.
    assert.ok(text.includes('exec ' + bin + ' "$@"'), `bin/${name} falls back to ${bin}`);
  }
  const client = fs.readFileSync(path.join(REPO, 'bin/inspect-command.mjs'), 'utf8');
  assert.ok(client.includes('type: "inspect"'), 'the client speaks the inspect frame');
  assert.ok(client.includes('PI_DESK_GIT_COMMAND_SOCKET'), 'the client uses the session broker socket');
  assert.ok(client.includes('PI_DESK_GIT_COMMAND_TOKEN'), 'the client presents the session bearer');
});
