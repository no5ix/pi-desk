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
const DANGEROUS_CONFIG_KEY = /^(?:core\.(?:hookspath|sshcommand|fsmonitor|attributesfile|pager|editor|askpass|worktree|bare)|extensions\.worktreeconfig|diff\..*\.(?:command|external|textconv)|difftool\..*\.cmd|merge\..*\.driver|merge\.default|pull\.(?:twohead|octopus)|mergetool\..*\.cmd|credential\.helper|protocol\.ext\.allow|remote\..*\.vcs|submodule\..*\.update|gpg\.(?:program|format))$/i;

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

export function validateGitCommand(args) {
  if (!Array.isArray(args) || args.length === 0 || args.length > 4096
    || args.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 1_000_000)) {
    return reject("invalid Git argument list");
  }
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "--version" || arg === "--help" || arg === "-h") {
      return index === 0 && args.length === 1 ? { ok: true } : reject("global help/version flags cannot be combined with a command");
    }
    if (arg === "-c" || (arg.startsWith("-c") && arg.length > 2)) {
      const assignment = arg === "-c" ? args[++index] : arg.slice(2);
      if (typeof assignment !== "string" || !assignment.includes("=")) return reject("Git -c requires key=value");
      if (isDangerousConfigKey(configKeyFromAssignment(assignment))) {
        return reject("overriding execution, hook, alias, filter, or credential configuration is blocked");
      }
      index += 1;
      continue;
    }
    if (["-C","--git-dir","--work-tree","--namespace","--exec-path","--config-env","--super-prefix"].includes(arg)
      || ["--git-dir=","--work-tree=","--namespace=","--exec-path=","--config-env=","--super-prefix="].some((prefix) => arg.startsWith(prefix))) {
      return reject("repository redirection and Git executable/config injection options are blocked");
    }
    if (["--no-pager","--paginate","--no-replace-objects","--no-optional-locks","--literal-pathspecs","--glob-pathspecs","--icase-pathspecs"].includes(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) return reject("unsupported global Git option: " + arg);
    break;
  }
  const command = args[index];
  if (!command) return reject("missing Git subcommand");
  if (!BUILTIN_COMMANDS.has(command)) return reject("Git aliases and external subcommands are not permitted: " + command);
  const rest = args.slice(index + 1);
  if (DENIED_COMMANDS.has(command)) return reject("low-level ref/object maintenance command is blocked: " + command);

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
      || /^-[A-Za-z]*[D fMC][A-Za-z]*$/.test(arg.replace(/ /g, "")))) {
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
