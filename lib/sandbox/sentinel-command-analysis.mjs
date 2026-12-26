import path from "node:path";
import { parse as parseBash, forEachChild } from "unbash";

const GIT_WRITE_SUBCOMMANDS = new Set([
  "add", "am", "apply", "checkout", "cherry-pick", "clean", "clone",
  "commit", "fetch", "gc", "init", "merge", "mv", "pull", "push",
  "rebase", "reset", "restore", "rm", "stash", "switch",
]);
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace",
  "--super-prefix", "--exec-path", "--config-env",
]);
const GIT_GLOBAL_FLAG_OPTIONS = new Set([
  "--paginate", "--no-pager", "--bare", "--literal-pathspecs",
  "--glob-pathspecs", "--icase-pathspecs", "--no-replace-objects",
  "--no-lazy-fetch", "--no-optional-locks", "--no-advice",
]);

function gitSubcommand(tokens) {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--") return { name: tokens[index + 1] ?? null, index: index + 1 };
    if (GIT_GLOBAL_VALUE_OPTIONS.has(token)) {
      index += 1;
      continue;
    }
    if (GIT_GLOBAL_FLAG_OPTIONS.has(token)) continue;
    if ([...GIT_GLOBAL_VALUE_OPTIONS].some((option) => option.startsWith("--") && token.startsWith(option + "="))) continue;
    if (token.startsWith("-C") && token.length > 2) continue;
    if (token.startsWith("-c") && token.length > 2) continue;
    if (token.startsWith("-")) return null;
    return { name: token, index };
  }
  return null;
}

function isGitWriteOperation(tokens, command) {
  if (!command) return false;
  const { name, index } = command;
  if (GIT_WRITE_SUBCOMMANDS.has(name)) return true;
  const args = tokens.slice(index + 1);
  if (name === "branch") return args.some((arg) => [
    "-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy", "--force",
    "--edit-description", "--set-upstream-to", "--unset-upstream",
  ].includes(arg)) || (
    !args.some((arg) => ["-l", "--list", "--show-current", "--merged", "--no-merged", "--contains", "--no-contains", "--points-at", "--format", "--sort"].includes(arg))
    && args.some((arg) => !arg.startsWith("-"))
  );
  if (name === "tag") {
    if (args.some((arg) => ["-l", "--list", "--contains", "--no-contains", "--points-at", "--merged", "--no-merged", "--sort", "--format"].includes(arg))) return false;
    return args.some((arg) => [
      "-a", "-s", "-u", "-f", "-d", "--annotate", "--sign", "--local-user",
      "--force", "--delete", "--cleanup",
    ].includes(arg)) || args.some((arg) => !arg.startsWith("-"));
  }
  if (name === "worktree") return ["add", "remove", "prune", "lock", "unlock", "move", "repair"].includes(args[0]);
  if (name === "submodule") return ["add", "update", "init", "deinit", "absorbgitdirs"].includes(args[0]);
  if (name === "remote") return ["add", "remove", "rename", "set-url", "set-head", "prune", "update"].includes(args[0]);
  return false;
}

const EXECUTABLE_ROOTS = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/local/bin", "/opt/homebrew/bin"];
const WRITE_COMMANDS = new Set(["touch", "mkdir", "rmdir", "rm", "mv", "cp", "install", "tee", "chmod", "chown", "ln", "truncate", "dd", "mkfifo", "mktemp"]);
const OUTPUT_FLAG_COMMANDS = new Set(["curl", "wget", "clang", "clang++", "cc", "c++", "gcc", "g++", "rustc", "swiftc", "ld", "go", "sort", "dotnet", "javac", "cmake", "swift", "cargo"]);
const OUTPUT_OPTIONS = {
  curl: ["-o", "--output"],
  wget: ["-O", "-o", "--output-document", "--output-file"],
  javac: ["-d"],
  cmake: ["-B"],
  cargo: ["--target-dir"],
  swift: ["--build-path"],
  dotnet: ["-o", "--output"],
  clang: ["-o"], "clang++": ["-o"], cc: ["-o"], "c++": ["-o"], gcc: ["-o"], "g++": ["-o"],
  rustc: ["-o"], swiftc: ["-o"], ld: ["-o"], go: ["-o"], sort: ["-o"],
};
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "fish"]);
const INLINE_INTERPRETERS = new Set(["python", "python2", "python3", "node", "deno", "bun", "ruby", "perl", "php", "osascript", "swift", "awk", "gawk"]);
const SCRIPT_INTERPRETERS = new Set(["python", "python2", "python3", "node", "deno", "bun", "ruby", "perl", "php", "osascript"]);
const COMMAND_WRAPPERS = new Set(["xargs", "exec", "eval", "source", ".", "nohup", "nice", "timeout", "stdbuf", "setsid", "busybox", "xcrun", "su", "doas", "pkexec"]);

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

/**
 * Parse Bash with Unbash and project its typed AST into the small command
 * summaries consumed by the filesystem-effect rules below. The AST remains the
 * source of truth for command boundaries, quoting, redirects, and nested scripts.
 */
function inspectBashAst(source) {
  const script = parseBash(source);
  const commands = [];
  const redirects = [];
  const errors = [];
  let dynamic = false;
  const dynamicNodeTypes = new Set(["SimpleExpansion", "ParameterExpansion", "CommandExpansion", "ArithmeticExpansion", "ArithmeticCommandExpansion", "ProcessSubstitution"]);

  function visit(node, ownerSource, insideHereDocBody = false) {
    let currentSource = ownerSource;
    if (node.type === "Script") {
      if (typeof node.source === "string") currentSource = node.source;
      for (const error of node.errors ?? []) {
        errors.push({ message: error.message, pos: error.pos });
      }
    }

    const inHereDocBody = insideHereDocBody || node.type === "HereDocBody";
    if (node.type === "Command") {
      const argv = [];
      if (node.name) argv.push(node.name.value);
      for (const argument of node.args ?? []) {
        argv.push(argument.type === "Word" ? argument.value : argument.text);
      }
      commands.push({
        source: currentSource.slice(node.pos, node.end),
        envAssignments: (node.prefix ?? [])
          .filter((entry) => entry.type === "Assignment")
          .map((entry) => entry.text),
        argv,
        redirects: (node.redirects ?? [])
          .filter((entry) => entry.type === "Redirect" || entry.type === "HereString")
          .map((entry) => ({
            op: entry.operator,
            target: entry.target?.value ?? "",
          })),
        hasHereDoc: (node.redirects ?? []).some((entry) => entry.type === "HereDoc"),
      });
    }

    if (dynamicNodeTypes.has(node.type) && (!inHereDocBody || node.type === "CommandExpansion" || node.type === "ProcessSubstitution")) {
      dynamic = true;
    }
    if (node.type === "Word" && !inHereDocBody) {
      const rawWord = currentSource.slice(node.pos, node.end);
      if (/^~(?:[^/\s]*)?(?:\/|$)/.test(rawWord)) dynamic = true;
    }

    if (node.type === "Redirect") {
      redirects.push({
        source: currentSource.slice(node.pos, node.end),
        op: node.operator,
        target: node.target?.value ?? "",
      });
    }

    forEachChild(node, (child) => visit(child, currentSource, inHereDocBody));
  }

  visit(script, source);
  return { commands, redirects, errors, dynamic };
}

function parseShellCommand(command) {
  if (typeof command !== "string" || !command.trim()) {
    return { ok: false, reason: "empty-command", commands: [] };
  }
  try {
    const parsed = inspectBashAst(command);
    return {
      ok: parsed.errors.length === 0,
      reason: parsed.errors[0]?.message,
      commands: parsed.commands,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "Bash parser failed",
      commands: [],
    };
  }
}

function optionValue(args, names) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    for (const name of names) {
      if (arg === name && args[i + 1]) return args[i + 1];
      if (arg.startsWith(name + "=")) return arg.slice(name.length + 1);
      if (name.startsWith("-") && name.length === 2 && arg.startsWith(name) && arg.length > 2) return arg.slice(2);
    }
  }
  return null;
}


function tarArchiveTarget(args) {
  // tar writes the archive named by -f/--file when the operation creates,
  // appends to, or updates it. Listing (t) and extraction (x) are not archive
  // writes: extraction escalates separately as archiveExtraction.
  let creates = false;
  let target = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--create" || arg === "--append" || arg === "--update") { creates = true; continue; }
    if (arg.startsWith("--file=")) { target = arg.slice("--file=".length); continue; }
    if (arg === "--file") { target = args[i + 1] ?? null; i += 1; continue; }
    if (arg.startsWith("--")) continue;
    if (/^-?[A-Za-z]+$/.test(arg)) {
      const letters = arg.startsWith("-") ? arg.slice(1) : arg;
      if (/[cau]/.test(letters)) creates = true;
      if (letters.includes("f") && !target) {
        const glued = /^-?[A-Za-z]*f(.+)$/.exec(arg);
        if (glued) target = glued[1];
        else { target = args[i + 1] ?? null; i += 1; }
      }
    }
  }
  return creates && target ? target : null;
}

function sedInPlaceTargets(args) {
  const targets = []; let scriptSeen = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      if (!scriptSeen && args[i + 1] !== undefined) { scriptSeen = true; i += 1; }
      targets.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-i") { if (args[i + 1] === "") i += 1; continue; }
    if (arg.startsWith("-i") || arg === "--in-place" || arg.startsWith("--in-place=")) continue;
    if (arg === "-e" || arg === "--expression" || arg === "-f" || arg === "--file") {
      scriptSeen = true; i += 1; continue;
    }
    if (arg.startsWith("--expression=") || arg.startsWith("--file=")) { scriptSeen = true; continue; }
    if (arg.startsWith("-")) continue;
    if (!scriptSeen) { scriptSeen = true; continue; }
    targets.push(arg);
  }
  return targets;
}

function perlInPlaceTargets(args) {
  const targets = []; let codeSeen = false; let scriptSeen = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      if (!codeSeen && !scriptSeen && args[i + 1] !== undefined) { scriptSeen = true; i += 1; }
      targets.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-e" || arg === "-E") { codeSeen = true; i += 1; continue; }
    if ((arg.startsWith("-e") || arg.startsWith("-E")) && arg.length > 2) { codeSeen = true; continue; }
    if (arg === "-i") { if (args[i + 1] === "") i += 1; continue; }
    if (/^-[A-Za-z]*i/.test(arg) || arg.startsWith("--inplace")) continue;
    if (["-I", "-M", "-m", "-F"].includes(arg)) { i += 1; continue; }
    if (arg.startsWith("-")) continue;
    if (codeSeen || scriptSeen) targets.push(arg);
    else scriptSeen = true;
  }
  return targets;
}
function writeTargetTokens(executable, tokens) {
  const args = tokens.slice(1);
  if (executable === "sed" && args.some((arg) => arg === "-i" || arg.startsWith("-i") || arg.startsWith("--in-place"))) {
    return sedInPlaceTargets(args);
  }
  if (executable === "perl" && args.some((arg) => /^-[A-Za-z]*i/.test(arg) || arg.startsWith("--inplace"))) {
    return perlInPlaceTargets(args);
  }
  if (executable === "tar") {
    const target = tarArchiveTarget(args);
    return target ? [target] : [];
  }
  if (["cp", "install", "ln"].includes(executable)) {
    const targetDirectory = optionValue(args, ["-t", "--target-directory"]);
    if (targetDirectory) return [targetDirectory];
    const operands = args.filter((arg) => arg !== "--" && !arg.startsWith("-"));
    return operands.length >= 2 ? [operands[operands.length - 1]] : [];
  }
  if (executable === "dd") {
    const output = args.find((arg) => arg.startsWith("of="));
    return output ? [output.slice(3)] : [];
  }
  if (["npm", "pnpm", "yarn", "bun"].includes(executable)) {
    const prefix = optionValue(args, ["--prefix"]);
    if (prefix) return [prefix];
  }
  if (["pip", "pip3"].includes(executable)) {
    const target = optionValue(args, ["--target", "--prefix", "--root"]);
    if (target) return [target];
  }
  if (executable === "cargo") {
    const root = optionValue(args, ["--root"]);
    if (root) return [root];
  }
  if (executable === "git" && args[0] === "clone") {
    const cloneArgs = args.slice(1);
    const valueOptions = new Set(["--origin", "--branch", "--upload-pack", "--depth", "--shallow-since", "--shallow-exclude", "--reference", "--reference-if-able", "--filter", "--server-option", "--template", "--jobs", "--config", "--revision", "--bundle-uri"]);
    const positional = [];
    let separateGitDir = null;
    for (let i = 0; i < cloneArgs.length; i += 1) {
      const arg = cloneArgs[i];
      if (arg === "--") { positional.push(...cloneArgs.slice(i + 1)); break; }
      if (arg === "--separate-git-dir" && cloneArgs[i + 1]) { separateGitDir = cloneArgs[++i]; continue; }
      if (arg.startsWith("--separate-git-dir=")) { separateGitDir = arg.slice("--separate-git-dir=".length); continue; }
      if (valueOptions.has(arg)) { i += 1; continue; }
      if (arg.startsWith("--") && arg.includes("=")) continue;
      if (["-o", "-b", "-u"].includes(arg)) { i += 1; continue; }
      if (arg.startsWith("-")) continue;
      positional.push(arg);
    }
    return [...(separateGitDir ? [separateGitDir] : []), ...(positional.length >= 2 ? [positional[positional.length - 1]] : [])];
  }
  const outputOption = OUTPUT_OPTIONS[executable];
  if (outputOption) {
    const value = optionValue(args, outputOption);
    return value ? [value] : [];
  }
  // The executable itself is never a write destination. Keep only operands;
  // otherwise an absolute invocation such as /usr/bin/touch ./file is falsely
  // treated as a write to /usr/bin/touch.
  return tokens.slice(1);
}
function resolveSimpleCommandPrefixes(parsed, fallbackTokens) {
  const first = parsed.ok ? parsed.commands.find((entry) => entry.argv.length > 0) : null;
  let argv = first ? [...first.argv] : [...fallbackTokens];
  const redirects = parsed.ok ? parsed.commands.flatMap((entry) => entry.redirects) : (first?.redirects ?? []);
  const redirectTargets = redirects.map((redirect) => redirect.target);
  const writeRedirectTargets = redirects
    .filter((redirect) => redirect.op === "<>" || !redirect.op.startsWith("<"))
    .filter((redirect) => !(redirect.op === ">&" && (/^\d+$/.test(redirect.target) || redirect.target === "-")))
    .map((redirect) => redirect.target);
  let needsReview = false;
  let noCommand = false;

  for (let pass = 0; pass < 4; pass += 1) {
    const executable = (argv[0] ?? "").replace(/^['"]|['"]$/g, "").split("/").at(-1);
    if (executable === "env") {
      if (!parsed.ok) { needsReview = true; break; }
      let index = 1;
      while (index < argv.length) {
        const arg = argv[index];
        if (arg === "--") { index += 1; break; }
        if (arg === "-i" || arg === "--ignore-environment") { index += 1; continue; }
        if (arg === "-u" || arg === "--unset") {
          if (!argv[index + 1]) { needsReview = true; break; }
          index += 2; continue;
        }
        if (arg.startsWith("--unset=") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { index += 1; continue; }
        if (arg.startsWith("-")) needsReview = true;
        break;
      }
      if (needsReview) break;
      argv = argv.slice(index);
      if (argv.length === 0) { noCommand = true; break; }
      continue;
    }
    if (executable === "builtin") {
      argv = argv.slice(1);
      if (argv.length === 0) { noCommand = true; break; }
      continue;
    }
    if (executable === "command") {
      let index = 1;
      while (index < argv.length && argv[index] === "-p") index += 1;
      if (argv[index] === "-v" || argv[index] === "-V") { noCommand = true; break; }
      if (argv[index] === "--") index += 1;
      else if (argv[index]?.startsWith("-")) { needsReview = true; break; }
      argv = argv.slice(index);
      if (argv.length === 0) { noCommand = true; break; }
      continue;
    }
    break;
  }
  if (!noCommand && ["env", "command", "builtin"].includes((argv[0] ?? "").split("/").at(-1))) needsReview = true;

  const executable = noCommand ? "" : (argv[0] ?? "").replace(/^['"]|['"]$/g, "").split("/").at(-1);
  return {
    tokens: noCommand ? [] : argv,
    redirectTargets,
    writeRedirectTargets,
    executable,
    needsReview,
  };
}

/**
 * Conservative preflight for deciding whether Bash needs an independent Sentinel
 * review. This is deliberately not a security boundary: Seatbelt remains the
 * enforcement boundary for commands classified as ordinary. It recognizes common
 * write intents and escalates dynamic or compound syntax; it cannot infer every
 * program's internal filesystem behavior.
 */
function analyzeSingleBashCommand({ command, cwd, workspaceRoots = [cwd], parsedOverride }) {
  if (typeof command !== "string" || !command.trim() || typeof cwd !== "string" || !path.isAbsolute(cwd)) {
    return { requiresSentinel: true, complete: false, reasons: ["invalid command or working directory"], paths: [] };
  }

  const roots = workspaceRoots.filter((root) => typeof root === "string" && path.isAbsolute(root)).map((root) => path.resolve(root));
  const reasons = [];
  const paths = [];
  // URLs contain slashes but do not name local filesystem paths.
  const source = command.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, " ");
  const parsed = parsedOverride ?? parseShellCommand(command);
  if (!parsed.ok) reasons.push("unparseable shell syntax: " + parsed.reason);
  const fallbackTokens = command.match(/"(?:\\.|[^"\\])*"|'(?:[^']|'')*'|[^\s]+/g) ?? [];
  const { tokens, redirectTargets, writeRedirectTargets, executable, needsReview: prefixNeedsReview } = resolveSimpleCommandPrefixes(parsed, fallbackTokens);
  const gitCommand = executable === "git" ? gitSubcommand(tokens) : null;
  const gitWrite = executable === "git" && isGitWriteOperation(tokens, gitCommand);
  const interpreterWrite = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|write_text|write_bytes|write|append|unlink|unlinkSync|remove|rmSync|rmdir|rmdirSync|mkdir|mkdirSync|makedirs|rename|renameSync|replace|copy|copyFile|copyFileSync|move|moveItem|copyItem|createFile|createWriteStream|openSync|file_put_contents|system|exec|spawn|popen|subprocess|child_process|download|rmtree)\s*\(/.test(source)
    || /\bopen(?:Sync)?\s*\([^)]*,\s*(?:mode\s*=\s*)?['"](?:r\+|rb\+|r\+b|[wa+x][a-z+]*)/.test(source)
    || /\bopen\s*\([^)]*(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC)/.test(source)
    // Perl's three-argument open uses a mode argument such as '>' or '>>',
    // and sysopen uses POSIX flags. Neither is covered by Python/Node open()
    // mode detection above.
    || (executable === "perl" && (/\bsysopen\s*\([^)]*(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC)/i.test(source)
      || /\bopen\s*(?:\([^)]*|[^;\n]*)['"](?:>>?|\+>)['"]/i.test(source)))
    || (executable === "php" && /\bfopen\s*\([^,]+,\s*['"](?:[waxc][bt+]*|r[bt]?\+)['"]/i.test(source));
  // Inspect parsed argv rather than raw source text: a quoted argument such as
  // clang -DNAME='-o /tmp/not-an-output' is not an output option.
  const outputFlagWrite = OUTPUT_FLAG_COMMANDS.has(executable)
    && Boolean(optionValue(tokens.slice(1), OUTPUT_OPTIONS[executable] ?? []));
  const redirectionWrite = parsed.ok
    ? parsed.commands.some((entry) => entry.redirects.some((redirect) => {
      if (redirect.op === "<>") return true;
      if (redirect.op.startsWith("<")) return false;
      // 2>&1 and 1>&- duplicate/close file descriptors; they do not open a path.
      if (redirect.op === ">&" && (/^\d+$/.test(redirect.target) || redirect.target === "-")) return false;
      return true;
    }))
    : /(?:^|[^<])(?:>>?|&>)(?=\s|[^=])/.test(source);
  const packagePrefixWrite = ["npm", "pnpm", "yarn", "bun"].includes(executable)
    && /(?:^|\s)--prefix(?:=|\s)/.test(source);
  const pipTargetWrite = ["pip", "pip3"].includes(executable) && /\binstall\b/.test(source)
    && /--(?:prefix|target|root)(?:=|\s)/.test(source);
  const cargoInstallTargetWrite = executable === "cargo" && /\binstall\b/.test(source)
    && /--root(?:=|\s)/.test(source);
  const gitConfigIndex = executable === "git" ? tokens.indexOf("config", 1) : -1;
  const gitConfigArgs = gitConfigIndex >= 0 ? tokens.slice(gitConfigIndex + 1) : [];
  // Distinguish Git config's explicit read/write actions from its default
  // query/set form. Output modifiers such as --show-origin do not select an
  // action: one positional key is a read, while key + value is a write.
  const gitConfigReadAction = gitConfigArgs.some((arg) => [
    "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "--list", "-l",
  ].includes(arg));
  const gitConfigWriteAction = gitConfigArgs.some((arg) => [
    "--add", "--replace-all", "--unset", "--unset-all", "--rename-section", "--remove-section", "--edit",
  ].includes(arg));
  const gitConfigValueOptions = new Set(["--file", "-f", "--type", "-t", "--default", "--comment"]);
  let gitConfigPositionals = 0;
  for (let index = 0; index < gitConfigArgs.length; index += 1) {
    const arg = gitConfigArgs[index];
    if (gitConfigValueOptions.has(arg)) { index += 1; continue; }
    if (arg.startsWith("--file=") || arg.startsWith("--type=") || arg.startsWith("--default=") || arg.startsWith("--comment=")
      || arg.startsWith("-f") && arg.length > 2 || arg.startsWith("-t") && arg.length > 2) continue;
    if (arg.startsWith("-")) continue;
    gitConfigPositionals += 1;
  }
  const gitConfigMayWrite = gitConfigIndex >= 0 && !gitConfigReadAction
    && (gitConfigWriteAction || gitConfigPositionals >= 2);
  const gitConfigScopeWrite = gitConfigMayWrite
    && gitConfigArgs.some((arg) => arg === "--global" || arg === "--system" || arg === "--file" || arg === "-f" || arg.startsWith("--file=") || (arg.startsWith("-f") && arg.length > 2));
  // Git's global options can redirect repository metadata and the work tree
  // without presenting the path as a positional operand (for example
  // --git-dir=/outside/.git). A write through either option must be reviewed
  // when its target is outside the session's granted roots.
  const gitMetadataTargets = executable === "git"
    ? ["--git-dir", "--work-tree"].map((name) => optionValue(tokens.slice(1), [name])).filter(Boolean)
    : [];
  const gitMetadataOutsideWrite = (gitWrite || gitConfigMayWrite)
    && gitMetadataTargets.some((target) => !roots.some((root) => inside(root, path.resolve(cwd, target))));
  const globalWrite = (executable === "sudo")
    || gitConfigScopeWrite
    || (executable === "brew" && /\b(?:install|upgrade|link|unlink|uninstall|remove|tap)\b/.test(tokens.slice(1).join(" ")))
    || (["npm", "pnpm", "yarn", "bun"].includes(executable) && /(?:^|\s)(?:-g|--global)(?:=|\s|$)/.test(source))
    || (["pip", "pip3"].includes(executable) && /\binstall\b/.test(source) && /(?:--user|--break-system-packages)/.test(source))
    || (executable === "cargo" && /\binstall\b/.test(source) && !/--root(?:=|\s)/.test(source))
    || (executable === "go" && /\binstall\b/.test(source))
    || (executable === "yarn" && /\bglobal\s+(?:add|remove|upgrade|uninstall)\b/.test(source))
    || (executable === "defaults" && /\bwrite\b/.test(source));
  if (globalWrite) reasons.push("command targets a global or system-level write location");
  if (gitMetadataOutsideWrite) reasons.push("Git write targets repository metadata or a work tree outside the session workspace");
  // Wrappers with nontrivial execution semantics are conservatively routed to
  // Sentinel; simple env and command prefixes were unwrapped above.
  const hasInlineCodeFlag = tokens.some((token) => ["-c", "-e", "-r", "-p", "--command", "--eval", "--print"].includes(token))
    || (SHELL_INTERPRETERS.has(executable) && tokens.some((token) => /^-[^-]*c/.test(token) || token.startsWith("--command=")));
  const shellInlineExecution = SHELL_INTERPRETERS.has(executable) && hasInlineCodeFlag;
  const shellScriptExecution = SHELL_INTERPRETERS.has(executable) && (
    tokens.includes("-s")
    || tokens.slice(1).some((token) => token !== "--" && !token.startsWith("-"))
    || parsed.commands.some((entry) => entry.hasHereDoc
      || entry.redirects.some((redirect) => redirect.op.startsWith("<")))
  );
  const perlPipeExecution = executable === "perl"
    && /\bopen\s*(?:\([^)]*|[^;\n]*)['"](?:\|-?|-\|)[^'"]*['"]|\bopen\s*(?:\([^)]*|[^;\n]*)['"][^'"]*\|['"]/i.test(source);
  const phpProcessExecution = executable === "php"
    && /\b(?:shell_exec|exec|system|passthru|proc_open|popen)\s*\(/i.test(source);
  const interpreterScriptExecution = SCRIPT_INTERPRETERS.has(executable) && !hasInlineCodeFlag
    && tokens.slice(1).some((token) => token !== "--" && !token.startsWith("-"));
  const inlineCommandExecution = interpreterScriptExecution
    || (INLINE_INTERPRETERS.has(executable) && hasInlineCodeFlag
      && /\b(?:system|exec|spawn|popen|subprocess|child_process)\b|do\s+shell\s+script/i.test(source))
    || perlPipeExecution || phpProcessExecution;
  const inlineCodeExecution = shellInlineExecution || shellScriptExecution || inlineCommandExecution
    || (["awk", "gawk"].includes(executable) && /\bsystem\s*\(/.test(source));
  const wrapperExecution = COMMAND_WRAPPERS.has(executable) || prefixNeedsReview;
  const findExecution = executable === "find" && /(?:^|\s)-(?:exec|execdir|delete)(?:\s|$)/.test(source);
  const archiveArgs = tokens.slice(1).join(" ");
  const archiveExtraction = (executable === "tar" && /(?:^|\s)(?:-[A-Za-z]*x[A-Za-z]*|x[A-Za-z]*)(?:\s|$)/.test(source))
    || (executable === "unzip" && !/(?:^|\s)(?:-l|-Z)(?:\s|$)/.test(source))
    || (["7z", "7zz"].includes(executable) && /(?:^|\s)(?:x|e)(?:\s|$)/.test(archiveArgs))
    || (executable === "bsdtar" && /(?:^|\s)-[A-Za-z]*x[A-Za-z]*(?:\s|$)/.test(source))
    || (executable === "ditto" && /(?:^|\s)-x(?:\s|$)/.test(source))
    || (executable === "jar" && /(?:^|\s)(?:x|xf|xvf|xvf)(?:\s|$)/.test(archiveArgs))
    || (executable === "cpio" && /(?:^|\s)(?:-i|--extract)(?:\s|$)/.test(source));
  const remoteOrCopyWrite = executable === "rsync" || executable === "scp";
  const indirectExecution = wrapperExecution || findExecution || inlineCodeExecution || archiveExtraction || remoteOrCopyWrite;
  if (indirectExecution) reasons.push("indirect or programmatic execution requires Sentinel review");
  const tarWriteTarget = executable === "tar" ? tarArchiveTarget(tokens.slice(1)) : null;
  const commandWriteIntent = WRITE_COMMANDS.has(executable) || gitWrite || interpreterWrite || outputFlagWrite || globalWrite || packagePrefixWrite || pipTargetWrite || cargoInstallTargetWrite || tarWriteTarget !== null || indirectExecution
    || (executable === "sed" && /(?:^|\s)-[^\s]*i/.test(source))
    || (executable === "perl" && /(?:^|\s)-[^\s]*i/.test(source));
  const writeIntent = commandWriteIntent || redirectionWrite;
  const pathTokens = commandWriteIntent
    ? [...writeTargetTokens(executable, tokens), ...writeRedirectTargets, ...(gitWrite || gitConfigMayWrite ? gitMetadataTargets : [])]
    : redirectionWrite ? writeRedirectTargets : [...tokens, ...redirectTargets, ...gitMetadataTargets];
  for (const raw of pathTokens) {
    const token = raw.replace(/^['"]|['"]$/g, "");
    if (!token || token.startsWith("-")) continue;
    // URLs are not local paths, but a command may contain a URL and a separate
    // local path in the same quoted interpreter argument.
    const pathToken = token.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, " ");
    // Search the whole token, not only argument boundaries: interpreters often
    // embed filesystem paths inside quoted source strings (python -c, node -e).
    for (const match of pathToken.matchAll(/\/[^\s"'<>|;&()]+/g)) {
      const candidate = match[0];
      const previous = match.index > 0 ? pathToken[match.index - 1] : undefined;
      // Only a slash at a path boundary starts an absolute path. A slash inside a
      // relative path (./vendor, foo/../inside.txt, a/b/c) is not one: those forms
      // are resolved against the command's cwd by the relative scans below.
      if (previous !== undefined && /[A-Za-z0-9_.]/.test(previous)) continue;
      const resolved = path.resolve(candidate);
      if (!writeIntent && EXECUTABLE_ROOTS.some((root) => inside(root, resolved))) continue;
      paths.push(resolved);
      if (writeIntent && !roots.some((root) => inside(root, resolved))) reasons.push("write target outside the session workspace: " + resolved);
    }
    // Paths embedded in quoted interpreter source (for example Python's
    // open('../secret', 'w')) are not standalone shell tokens. Inspect relative
    // path literals too, but only escalate them when the command has write intent.
    const relativePattern = /(?:^|[("'=,:])((?:[^/\s"'<>|;&()]+\/)*(?:\.\.\/|\.\/)[^\s"'<>|;&()]*)/g;
    const bareRelativePattern = /(?:^|[("'=,:/])(\.\.|\.)['",)]/g;
    if (token === "." || token === "..") {
      const resolved = path.resolve(cwd, token);
      paths.push(resolved);
      if (writeIntent && !roots.some((root) => inside(root, resolved))) reasons.push("write target escapes the session workspace: " + token);
    }
    for (const match of pathToken.matchAll(bareRelativePattern)) {
      const resolved = path.resolve(cwd, match[1]);
      paths.push(resolved);
      if (writeIntent && !roots.some((root) => inside(root, resolved))) reasons.push("write target escapes the session workspace: " + match[1]);
    }
    for (const match of pathToken.matchAll(relativePattern)) {
      const candidate = match[1].replace(/[),]+$/, "");
      if (!candidate) continue;
      const resolved = path.resolve(cwd, candidate);
      paths.push(resolved);
      if (writeIntent && !roots.some((root) => inside(root, resolved))) {
        reasons.push("write target escapes the session workspace: " + candidate);
      }
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    requiresSentinel: uniqueReasons.length > 0,
    complete: !uniqueReasons.some((reason) => reason.includes("dynamic") || reason.includes("compound") || reason.includes("unparseable")),
    reasons: uniqueReasons,
    paths: [...new Set(paths)],
    // Internal signal used by the whole-program pass when shell built-ins change
    // the working directory before a later relative write.
    writeIntent,
  };
}

/**
 * Analyze a complete Bash program by walking Unbash's AST. Every simple command
 * is evaluated independently, so harmless command lists, pipelines, and control
 * flow no longer trigger Sentinel merely because they contain multiple nodes.
 * Redirect nodes are also analyzed independently to cover redirects attached to
 * compound commands (for example: { echo hi; } > output.txt).
 */
export function analyzeBashCommand(input) {
  const { command, cwd, workspaceRoots = [cwd] } = input ?? {};
  if (typeof command !== "string" || !command.trim() || typeof cwd !== "string" || !path.isAbsolute(cwd)) {
    return { requiresSentinel: true, complete: false, reasons: ["invalid command or working directory"], paths: [] };
  }

  let ast;
  try {
    ast = inspectBashAst(command);
  } catch (error) {
    return {
      requiresSentinel: true,
      complete: false,
      reasons: ["Bash AST parsing failed: " + (error instanceof Error ? error.message : String(error))],
      paths: [],
    };
  }

  if (ast.errors.length > 0) {
    const detail = ast.errors.map((error) => error.message).join("; ");
    return {
      requiresSentinel: true,
      complete: false,
      reasons: ["unparseable Bash syntax: " + detail],
      paths: [],
    };
  }

  const results = [];
  for (const entry of ast.commands) {
    if (!entry.source.trim()) continue;
    results.push(analyzeSingleBashCommand({
      command: entry.source,
      cwd,
      workspaceRoots,
      parsedOverride: { ok: true, commands: [entry] },
    }));
  }

  // A redirect applied to a compound command is not necessarily part of any
  // simple Command node's source range. Analyze each Redirect AST node as a
  // standalone redirection; duplicates are harmless and deduplicated below.
  for (const redirect of ast.redirects) {
    if (!redirect.source.trim()) continue;
    results.push(analyzeSingleBashCommand({
      command: redirect.source,
      cwd,
      workspaceRoots,
      parsedOverride: {
        ok: true,
        commands: [{ argv: [], redirects: [{ op: redirect.op, target: redirect.target }] }],
      },
    }));
  }

  // A shell keeps cwd changes across a command list. Analyzing each simple
  // command against the original cwd would otherwise miss:
  //   cd /tmp && touch relative-file
  //   pushd /tmp; python -c "open('relative-file', 'w').write('x')"
  // Only escalate when the same program also contains a write intent.
  const changesWorkingDirectory = ast.commands.some((entry) => {
    const name = (entry.argv[0] ?? "").split("/").at(-1);
    return name === "cd" || name === "pushd" || name === "popd";
  });
  const cwdMutationWithWrites = changesWorkingDirectory && results.some((result) => result.writeIntent);
  if (cwdMutationWithWrites) {
    results.push({
      requiresSentinel: true,
      complete: false,
      reasons: ["relative write destinations may be affected by a shell working-directory change"],
      paths: [],
    });
  }

  // The AST identifies real expansions without confusing quoted literals,
  // comments, or ordinary here-document parameter expansion with executable
  // command construction.
  if (ast.dynamic) {
    results.push({
      requiresSentinel: true,
      complete: false,
      reasons: ["dynamic shell expansion or command construction"],
      paths: [],
    });
  }

  const reasons = [...new Set(results.flatMap((result) => result.reasons))];
  const paths = [...new Set(results.flatMap((result) => result.paths))];
  return {
    requiresSentinel: results.some((result) => result.requiresSentinel),
    complete: results.every((result) => result.complete),
    reasons,
    // Per-command relative paths were resolved against the original cwd. Once
    // the script changes directories, exposing them as resolved paths is
    // misleading, so leave the destination list empty for Sentinel to inspect.
    paths: cwdMutationWithWrites ? [] : paths,
  };
}

