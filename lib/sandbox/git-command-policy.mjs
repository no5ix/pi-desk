// Host-side policy for Git commands requested by a strict-mode session.
// This is an argv policy, not shell-string matching: the Git shim sends argv
// and the host validates it before spawning the real Git executable.
const BUILTIN_COMMANDS = new Set([
  "add","am","annotate","apply","archive","bisect","blame","branch","bundle","checkout",
  "cherry","cherry-pick","citool","clean","clone","commit","describe","diff",
  "fetch","format-patch","fsck","grep","init","log","maintenance","merge","mv",
  "notes","pull","push","range-diff","rebase","reflog","remote","repack","replace",
  "reset","restore","revert","rm","show","sparse-checkout","stash","status","submodule",
  "switch","tag","worktree","verify-commit","verify-tag","version","whatchanged",
  "config","count-objects","diff-tree","for-each-ref","ls-files","ls-remote","ls-tree",
  "merge-base","name-rev","rev-parse","rev-list","show-ref","shortlog","show-branch",
  "check-attr","check-ignore","check-mailmap","check-ref-format","column",
  "fast-export","fast-import","help","index-pack","interpret-trailers","mailinfo",
  "mktag","mktree","pack-objects","patch-id","read-tree","send-pack","update-index",
  "var","write-tree","cat-file","hash-object","unpack-objects","unpack-file",
  "show-index","diff-index","diff-files","diff-cache",
]);
const DENIED_COMMANDS = new Set([
  // Low-level commands can mutate arbitrary refs or shared object storage and
  // bypass the normal porcelain + pre-push safety policy.
  "update-ref","symbolic-ref","replace","filter-branch","gc","prune","repack",
  "pack-refs","maintenance","send-pack","fast-import",
]);
const DANGEROUS_CONFIG_KEY = /^(?:core\.(?:hookspath|sshcommand|fsmonitor|attributesfile|pager|editor|askpass|worktree)|extensions\.worktreeconfig|diff\..*\.(?:command|external|textconv)|difftool\..*\.cmd|merge\..*\.driver|merge\.default|pull\.(?:twohead|octopus)|mergetool\..*\.cmd|credential\.helper|protocol\.ext\.allow|remote\..*\.vcs|submodule\..*\.update|gpg\.(?:program|format)|gpg\..*\.program|sequence\.editor|interactive\.difffilter|man\.viewer|man\..*\.cmd|web\.browser)$/i;

function configKeyFromAssignment(value) {
  const index = value.indexOf("=");
  return index < 1 ? null : value.slice(0, index).toLowerCase();
}
function isDangerousConfigKey(key) {
  if (!key) return false;
  return DANGEROUS_CONFIG_KEY.test(key)
    || key.startsWith("include.")
    || key.startsWith("includeif.")
    || key.startsWith("filter.")
    || key.startsWith("alias.");
}
function reject(message) { return { ok: false, error: "pi-desk Git policy: " + message }; }

// The argv in front of the subcommand is split in one place. The argv policy
// and the push preflight must agree about where the command starts, or a
// leading `-c key=value` is a credential-config override in one view and a
// refspec in the other.
function splitGlobalOptions(args) {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "--version" || arg === "--help" || arg === "-h") {
      if (index === 0 && args.length === 1) return { versionOnly: true };
      return { error: "global help/version flags cannot be combined with a command" };
    }
    if (arg === "-c" || (arg.startsWith("-c") && arg.length > 2)) {
      const assignment = arg === "-c" ? args[index + 1] : arg.slice(2);
      if (typeof assignment !== "string" || !assignment.includes("=")) return { error: "Git -c requires key=value" };
      if (isDangerousConfigKey(configKeyFromAssignment(assignment))) {
        return { error: "overriding execution, hook, alias, filter, or credential configuration is blocked" };
      }
      index += 2;
      continue;
    }
    if (["-C","--git-dir","--work-tree","--namespace","--exec-path","--config-env","--super-prefix"].includes(arg)
      || ["--git-dir=","--work-tree=","--namespace=","--exec-path=","--config-env=","--super-prefix="].some((prefix) => arg.startsWith(prefix))) {
      return { error: "repository redirection and Git executable/config injection options are blocked" };
    }
    if (["--no-pager","--paginate","--no-replace-objects","--no-optional-locks","--literal-pathspecs","--glob-pathspecs","--icase-pathspecs"].includes(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) return { error: "unsupported global Git option: " + arg };
    break;
  }
  const command = args[index];
  if (!command) return { error: "missing Git subcommand" };
  return { command, rest: args.slice(index + 1) };
}

export function validateGitCommand(args) {
  if (!Array.isArray(args) || args.length === 0 || args.length > 4096
    || args.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 1_000_000)) {
    return reject("invalid Git argument list");
  }
  const parsed = splitGlobalOptions(args);
  if (parsed.error) return reject(parsed.error);
  if (parsed.versionOnly) return { ok: true };
  const { command, rest } = parsed;
  if (!BUILTIN_COMMANDS.has(command)) return reject("Git aliases and external subcommands are not permitted: " + command);
  if (DENIED_COMMANDS.has(command)) return reject("low-level ref/object maintenance command is blocked: " + command);

  // These options replace Git's normal transport helper with a caller-selected
  // executable. The child still runs under Seatbelt, but must not inherit the
  // broker's special Git-metadata write allowance or transport environment.
  const executableOverride = command === "clone"
    ? rest.some((arg) => arg === "--upload-pack" || arg.startsWith("--upload-pack=") || arg === "-u" || /^-u.+/.test(arg))
    : ["fetch", "pull"].includes(command)
      ? rest.some((arg) => arg === "--upload-pack" || arg.startsWith("--upload-pack="))
      : command === "push"
        ? rest.some((arg) => arg === "--receive-pack" || arg.startsWith("--receive-pack=")
          || arg === "--exec" || arg.startsWith("--exec="))
        : false;
  if (executableOverride) {
    return reject("custom Git transport executables are blocked in the session broker");
  }
  if (command === "clone") {
    // git clone's --config/-c options are subcommand-local: the global -c
    // parser above does not see them. Clone may use these values during fetch
    // and checkout, so reject dangerous execution/credential/filter settings
    // before the host Git process can execute a helper or smudge filter.
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      let assignment = null;
      if (arg === "--config" || arg === "-c") {
        assignment = rest[index + 1];
        if (typeof assignment !== "string" || !assignment.includes("=")) {
          return reject("git clone --config requires key=value");
        }
        index += 1;
      } else if (arg.startsWith("--config=")) {
        assignment = arg.slice("--config=".length);
      } else if (arg.startsWith("-c") && arg.length > 2) {
        assignment = arg.slice(2);
      }
      if (assignment && isDangerousConfigKey(configKeyFromAssignment(assignment))) {
        return reject("git clone cannot configure execution, hook, filter, alias, or credential settings");
      }
    }
  }

  if (command === "push") {
    for (const arg of rest) {
      if (["--force","-f","--force-with-lease","--delete","-d","--mirror","--prune","--prune-tags","--no-verify"].includes(arg)
        || (arg.startsWith("--force-with-lease=") || arg.startsWith("--delete="))) {
        return reject("force pushes, remote ref deletion, mirror pushes, and pruning are blocked");
      }
      // A leading '+' forces an update; an empty source before ':' deletes a ref.
      if (arg.startsWith("+") || arg.startsWith(":")) {
        return reject("forced refspecs and remote ref deletion are blocked");
      }
      if (/^-[A-Za-z]*[fd][A-Za-z]*$/.test(arg)) {
        return reject("force pushes and remote ref deletion are blocked");
      }
    }
  }
  // These porcelain modes execute caller-controlled commands in Git's process
  // tree. The broker's metadata allowance must never be inherited by such code.
  if (command === "bisect" && rest.some((arg) => arg === "run")) {
    return reject("git bisect run is blocked because it executes an arbitrary command");
  }
  if (command === "submodule" && rest.some((arg) => arg === "foreach")) {
    return reject("git submodule foreach is blocked because it executes an arbitrary command");
  }
  if (command === "rebase" && rest.some((arg) => arg === "--exec" || arg === "-x" || arg.startsWith("--exec="))) {
    return reject("git rebase --exec is blocked because it executes an arbitrary command");
  }
  if (rest.some((arg) => ["--ext-diff","--textconv","--open-files-in-pager"].includes(arg)
    || arg.startsWith("--open-files-in-pager="))) {
    return reject("external diff and pager commands are blocked in the Git broker");
  }
  if (command === "branch") {
    if (rest.some((arg) => ["-D","-f","--force","-M","-C"].includes(arg)
      || /^-[A-Za-z]*[DfMC][A-Za-z]*$/.test(arg))) {
      return reject("force-deleting, force-moving, or force-copying local branches is blocked");
    }
  }
  if (command === "checkout" && rest.some((arg) => arg === "-B" || arg.startsWith("-B"))) {
    return reject("git checkout -B is blocked because it force-resets a branch");
  }
  if (command === "switch" && rest.some((arg) => arg === "-C" || arg.startsWith("-C"))) {
    return reject("git switch -C is blocked because it force-resets a branch");
  }
  if (command === "reflog" && ["expire","delete"].includes(rest[0])) {
    return reject("reflog expiration/deletion is blocked because it destroys recovery history");
  }
  if (command === "tag" && (rest.includes("-f") || rest.includes("--force") || rest.some((arg) => /^-[A-Za-z]*f[A-Za-z]*$/.test(arg)))) {
    return reject("force-replacing local tags is blocked");
  }
  if (["merge","pull","rebase","cherry-pick"].includes(command)) {
    const strategies = new Set(["ort","recursive","resolve","octopus","ours","subtree"]);
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "-s" || rest[i] === "--strategy") {
        if (!strategies.has(rest[i + 1])) return reject("external Git merge strategies are blocked");
        i += 1;
      } else if (rest[i].startsWith("--strategy=")) {
        if (!strategies.has(rest[i].slice("--strategy=".length))) return reject("external Git merge strategies are blocked");
      } else if (rest[i].startsWith("-s") && rest[i].length > 2) {
        if (!strategies.has(rest[i].slice(2))) return reject("external Git merge strategies are blocked");
      }
    }
  }
  if (command === "worktree") {
    const subcommand = rest.find((arg) => !arg.startsWith("-"));
    if (["add","remove","move","prune","repair","lock","unlock"].includes(subcommand)) {
      return reject("worktree lifecycle changes must use the host-owned worktree capability");
    }
  }
  if (command === "config") {
    if (rest.includes("--system") || rest.includes("--file") || rest.some((arg) => arg.startsWith("--file=")) || rest.includes("--blob")) {
      return reject("system and arbitrary-file Git configuration changes are blocked");
    }
    for (const arg of rest) {
      if (isDangerousConfigKey(arg.toLowerCase()) || isDangerousConfigKey(configKeyFromAssignment(arg))) {
        return reject("execution, hook, alias, filter, and credential configuration cannot be changed");
      }
    }
  }
  return { ok: true };
}

// Git feeds its own `pre-push` hook only the ref updates it treats as ordinary:
// measured on Git 2.54 (Apple Git-157), a create, a fast-forward and a *forced*
// update each arrive on the hook's stdin, while a plain non-forced
// non-fast-forward update starts the hook with an EMPTY stdin — the hook's
// per-ref loop never sees the one update it exists to reject, and the push
// reaches the remote. `--force`, `+refspec` and `--delete` do feed the hook,
// and the argv policy above refuses them. So the broker judges the plain shape
// itself, and this is the argv half of that gate.
//
// A push the broker cannot name every moved ref for returns null: the caller
// then runs Git exactly as before, with the hook and the remote's own checks.
const PUSH_VALUE_OPTION_LIST = ["-o", "--push-option", "--receive-pack", "--exec", "--recurse-submodules", "--repo"];
const PUSH_VALUE_OPTIONS = new Set(PUSH_VALUE_OPTION_LIST);
// These modes move refs argv does not name, so no per-ref judgement exists.
const PUSH_MULTI_REF_OPTIONS = new Set(["--all", "--tags", "--multiple", "--follow-tags", "--autotag"]);
const PUSH_BOOLEAN_OPTIONS = new Set([
  "-q", "--quiet", "-v", "--verbose", "--dry-run", "--atomic", "--no-atomic",
  "--thin", "--no-thin", "--signed", "--no-signed", "-u", "--set-upstream",
  "--porcelain", "--summary", "--no-summary", "--ipv4", "--ipv6", "-4", "-6",
]);

function isShortBranchName(value) {
  // A short source is a branch (`refs/heads/<name>`) only when it is not a
  // commit id: a bare commit has no remote branch name to be given.
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) && !/^[0-9a-f]{7,64}$/i.test(value);
}

/**
 * Describe the refs a `git push` argv intends to move.
 * @returns { remote, updates: [{ local, remoteRef }] } | null, where a null
 *   `local` means the current branch and a null `remoteRef` means the source's
 *   own branch name.
 */
export function describePushUpdates(args) {
  if (!Array.isArray(args) || args.length === 0) return null;
  const parsed = splitGlobalOptions(args);
  if (parsed.error || parsed.versionOnly || parsed.command !== "push") return null;
  const positionals = [];
  for (let i = 0; i < parsed.rest.length; i += 1) {
    const arg = parsed.rest[i];
    if (arg === "--") { positionals.push(...parsed.rest.slice(i + 1)); break; }
    if (PUSH_MULTI_REF_OPTIONS.has(arg)) return null;
    if (PUSH_VALUE_OPTIONS.has(arg) || PUSH_VALUE_OPTION_LIST.some((name) => arg.startsWith(name + "="))) {
      // --repo re-targets the remote the update lands on; this gate judges the
      // remote argv names, so it declines the shape.
      if (arg === "--repo" || arg.startsWith("--repo=")) return null;
      if (PUSH_VALUE_OPTIONS.has(arg)) i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      // Only a known boolean flag is safe to ignore: an unrecognised option may
      // take a separate value, which would shift every positional after it.
      if (PUSH_BOOLEAN_OPTIONS.has(arg) || /^-[qv46]+$/.test(arg)) continue;
      return null;
    }
    positionals.push(arg);
  }
  let remote = "origin";
  let refspecs = positionals;
  if (positionals.length === 1 && !positionals[0].includes(":")) {
    remote = positionals[0];
    refspecs = [];
  } else if (positionals.length >= 2) {
    remote = positionals[0];
    refspecs = positionals.slice(1);
  }
  if (refspecs.length === 0) {
    // `git push` with no refspec moves the current branch under its own name.
    return { remote, updates: [{ local: null, remoteRef: null }] };
  }
  const updates = [];
  for (const spec of refspecs) {
    const colon = spec.indexOf(":");
    let local = spec;
    let remoteRef = null;
    if (colon >= 0) {
      local = spec.slice(0, colon);
      remoteRef = spec.slice(colon + 1);
      // One empty end is a deletion (the argv policy refuses it) or a
      // branchmap; '*' in either end maps many refs.
      if (!local || !remoteRef || local.includes("*") || remoteRef.includes("*")) return null;
    }
    if (!local || local.startsWith("+") || local.startsWith(":") || (remoteRef ?? "").startsWith("+")) return null;
    // A source with no remote name must be a branch, or no ref can be named.
    if (!remoteRef && local !== "HEAD" && !local.startsWith("refs/") && !isShortBranchName(local)) return null;
    updates.push({ local, remoteRef });
  }
  return { remote, updates };
}
