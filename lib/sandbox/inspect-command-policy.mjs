// Policy for the host-mediated, read-only process-inspection broker.
//
// Root cause this addresses (measured on macOS): /bin/ps and /usr/bin/top carry
// private entitlements (`com.apple.private.persona-mgmt`,
// `com.apple.system-task-ports.read`), and macOS refuses execve of
// entitlement-gated system binaries from ANY sandboxed process - EPERM at the
// AMFI layer. No Seatbelt rule, at any depth, can widen that platform policy:
// a sandboxed process cannot exec these binaries, full stop. Every other
// ordinary command (ls, find, grep, cat, head, tail, file, stat, lsof, df, du,
// which, uptime, vm_stat, sysctl) runs inside the sandbox unchanged - the
// sandboxed profile denies no binary names except Git (the host broker owns
// Git by design).
//
// So the inspection binaries the OS gates run on the HOST side of the existing
// per-session broker, under a fixed binary table and a strict read-only
// argument grammar. This module is the whole grammar; it is pure (no fs, no
// spawn) so it is testable everywhere.
//
// What the broker refuses, in order:
//  - any name outside the fixed table { ps, top } (this is NOT a command
//    allowlist for the session: the session's shell keeps executing everything
//    the OS permits; only the two OS-gated inspection binaries are brokered);
//  - any argument shape that can write files, attach to processes, run as a
//    daemon, or exceed bounded output/samples;
//  - anything a shell would have to interpret: no token contains NUL/newline.

export const INSPECT_BINARIES = Object.freeze({
  ps: Object.freeze({ bin: '/bin/ps' }),
  top: Object.freeze({ bin: '/usr/bin/top' }),
});

/** Frame/argument bounds shared with the launcher. */
export const INSPECT_MAX_ARGS = 64;
export const INSPECT_MAX_ARG_LENGTH = 4096;
export const INSPECT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const INSPECT_TIMEOUT_MS = 120_000;

const PS_VALUELESS = new Set(['A', 'a', 'c', 'cc', 'E', 'e', 'f', 'h', 'j', 'L', 'l', 'M', 'm', 'n', 'r', 'T', 'v', 'w', 'W', 'x', 'X']);
// ps value flags: format/list options. Values are user/group lists, pid lists,
// tty lists, session lists, and format strings.
const PS_VALUE_FLAGS = new Set(['o', 'O', 't', 'u', 'U', 'p', 'g', 'G', 'q', 's']);
// Format/list values: identifiers, headers ('='), negation ('^'), separators,
// and spaces inside a header. Never shell metacharacters.
const PS_VALUE_PATTERN = /^[A-Za-z0-9,=^+._:%/\- ]{1,4096}$/;
const PS_POSITIONAL_PATTERN = /^[0-9]{1,10}$/;
// top long flags that take a value, each with a validator over the next token.
const TOP_VALUE_FLAGS = new Map([
  ['l', (v) => isIntegerInRange(v, 1, 1000)],
  ['n', (v) => isIntegerInRange(v, 0, 100000)], // BSD top accepts -n 0 (header only)
  ['d', (v) => isDecimalInRange(v, 0.1, 60)],
  ['u', (v) => /^[A-Za-z0-9._-]{1,64}$/.test(v)],
  ['U', (v) => /^[A-Za-z0-9._-]{1,64}$/.test(v)],
  ['pid', (v) => /^[0-9]{1,10}$/.test(v)],
  ['o', (v) => /^[A-Za-z0-9._-]{1,64}$/.test(v)],
  ['stats', (v) => /^[A-Za-z0-9,._-]{1,4096}$/.test(v)],
  ['stats_keys', (v) => /^[A-Za-z0-9,._-]{1,4096}$/.test(v)],
  ['sort', (v) => /^[A-Za-z0-9._-]{1,64}$/.test(v)],
  ['order', (v) => /^[A-Za-z,]{1,64}$/.test(v)],
  ['w', (v) => isIntegerInRange(v, 1, 2000)],
  ['width', (v) => isIntegerInRange(v, 1, 2000)],
]);
// Single-letter top flags that take no value.
const TOP_VALUELESS_SHORT = new Set(['x', 'X', 'E', 'F', 'j', 'a']);
// Long top flags that take no value. Explicitly NOT listed (and refused):
//  -O <file> (writes a file), -daemon (runs as a daemon), -watch <pid>
//  (attaches to a process - process control), -sample (spindump sampling),
//  -iface/-network (live capture), -index (forces a sample index file).
const TOP_VALUELESS_LONG = new Set([
  'nonsymbolic', 'no_normalize', 'no_specific_values', 'bytes', 'powerOf10',
  'precanonicalize', 'no_index', 'no_specific_values', 'force_flat',
]);

function isIntegerInRange(value, min, max) {
  if (!/^[0-9]{1,10}$/.test(value)) return false;
  const n = Number(value);
  return n >= min && n <= max;
}

function isDecimalInRange(value, min, max) {
  if (!/^[0-9]{1,3}(\.[0-9]{1,3})?$/.test(value)) return false;
  const n = Number(value);
  return n >= min && n <= max;
}

function basicRefusals(args) {
  if (!Array.isArray(args)) return 'inspect arguments must be an array';
  if (args.length > INSPECT_MAX_ARGS) return 'too many inspect arguments';
  for (const arg of args) {
    if (typeof arg !== 'string') return 'inspect arguments must be strings';
    if (arg.length === 0 || arg.length > INSPECT_MAX_ARG_LENGTH) return 'inspect argument length is out of bounds';
    // A token with a newline/NUL is not something a single argv entry should
    // carry; refusing it removes every "argument becomes a script" surface.
    if (arg.includes(String.fromCharCode(0)) || arg.includes(String.fromCharCode(10))) {
      return 'inspect arguments must not contain NUL or newline';
    }
  }
  return null;
}

function validatePsArguments(args) {
  const refusals = basicRefusals(args);
  if (refusals) return refusals;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    // BSD ps takes option clusters with a leading dash ("-axo") AND bare
    // option words ("aux", "ef") - the failed session's own invocation is
    // `ps aux`. A token is an option cluster when it starts with '-' (GNU
    // long options are refused: macOS ps has none) or is a pure letter word;
    // digit-only tokens are positional pids.
    let cluster;
    if (token.startsWith('-') && token.length > 1) {
      if (token.startsWith('--')) return 'ps: GNU-style long options are not supported';
      cluster = token.slice(1).split('');
    } else if (token === '-') {
      continue;
    } else if (/^[0-9]{1,10}$/.test(token)) {
      continue; // positional pid
    } else if (/^[A-Za-z]{1,20}$/.test(token)) {
      cluster = token.split('');
    } else {
      return 'ps: positional arguments must be pids';
    }
    // Walk the cluster; a value flag consumes the REST of the cluster, or
    // the next token when the cluster is exhausted (ps accepts "-o pid" and
    // "-opid" and "axo pid").
    for (let c = 0; c < cluster.length; c++) {
      const flag = cluster[c];
      if (PS_VALUE_FLAGS.has(flag)) {
        const rest = cluster.slice(c + 1).join('');
        const value = rest.length > 0 ? rest : args[++i];
        if (value === undefined) return 'ps: -' + flag + ' requires a value';
        if (!PS_VALUE_PATTERN.test(value)) return 'ps: -' + flag + ' value is not an inspection list/format';
        break;
      }
      if (PS_VALUELESS.has(flag)) continue;
      return 'ps: unsupported option -' + flag;
    }
  }
  return null;
}

function validateTopArguments(args) {
  const refusals = basicRefusals(args);
  if (refusals) return refusals;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('-')) return 'top: positional arguments are not supported';
    const flag = token.replace(/^-+/, '');
    if (flag.length === 0) return 'top: malformed option';
    if (TOP_VALUE_FLAGS.has(flag)) {
      const value = args[++i];
      if (value === undefined) return 'top: -' + flag + ' requires a value';
      if (!TOP_VALUE_FLAGS.get(flag)(value)) return 'top: -' + flag + ' value is out of bounds';
      continue;
    }
    if (flag.length === 1) {
      if (TOP_VALUELESS_SHORT.has(flag)) continue;
      return 'top: unsupported option -' + flag;
    }
    if (TOP_VALUELESS_LONG.has(flag)) continue;
    return 'top: unsupported option -' + flag;
  }
  return null;
}

/**
 * The broker's whole decision for one inspect frame. Returns
 * { ok: true, bin, argv } when the fixed binary may run unsandboxed with
 * exactly these arguments, or { ok: false, reason }.
 */
export function validateInspectRequest(name, args) {
  const entry = Object.prototype.hasOwnProperty.call(INSPECT_BINARIES, name) ? INSPECT_BINARIES[name] : null;
  if (!entry) return { ok: false, reason: 'inspect binary must be ps or top' };
  const reason = name === 'ps' ? validatePsArguments(args) : validateTopArguments(args);
  if (reason) return { ok: false, reason };
  return { ok: true, bin: entry.bin, argv: args.slice() };
}
