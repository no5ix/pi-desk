import path from "node:path";

const EXECUTABLE_ROOTS = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/local/bin", "/opt/homebrew/bin"];
const WRITE_COMMANDS = new Set(["touch", "mkdir", "rmdir", "rm", "mv", "cp", "install", "tee", "chmod", "chown", "ln", "truncate", "dd", "mkfifo"]);
const OUTPUT_FLAG_COMMANDS = new Set(["curl", "wget", "clang", "clang++", "cc", "c++", "gcc", "g++", "rustc", "swiftc", "ld", "go", "sort", "dotnet", "javac", "cmake", "swift", "cargo"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "fish"]);
const INLINE_INTERPRETERS = new Set(["python", "python2", "python3", "node", "deno", "bun", "ruby", "perl", "php", "osascript", "swift", "awk", "gawk"]);
const COMMAND_WRAPPERS = new Set(["xargs", "exec", "eval", "source", ".", "builtin", "nohup", "nice", "timeout", "stdbuf", "setsid", "busybox", "xcrun", "su", "doas", "pkexec"]);

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

/** Detect expansions only where Bash would interpret them, not inside literals. */
function hasDynamicShellSyntax(command) {
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === "\\") {
        const next = command[i + 1];
        if (next === "$" || next === "\`" || next === '"' || next === "\\") i += 1;
        continue;
      }
      if (c === '"') { quote = null; continue; }
      if (c === "$" || c === "\`") return true;
      continue;
    }
    if (c === "\\") { i += 1; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "#" && (i === 0 || /[\s;|&()]/.test(command[i - 1]))) {
      while (i < command.length && command[i] !== "\n") i += 1;
      continue;
    }
    if (c === "$" || c === "\`" || ((c === "<" || c === ">") && command[i + 1] === "(")) return true;
    if (c === "~" && (i === 0 || /[\s=:]/.test(command[i - 1]))
      && (i + 1 === command.length || !/\s/.test(command[i + 1]))) return true;
  }
  return false;
}


const UNSUPPORTED_SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function", "time", "coproc", "{", "}", "!"]);
function splitShellSegments(command) {
  const segments = []; let current = ""; let quote = null; let depth = 0; let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (quote) { current += c; if (c === "\\" && quote === '"' && i + 1 < command.length) current += command[++i]; else if (c === quote) quote = null; i++; continue; }
    if (c === "\\" && i + 1 < command.length) { current += c + command[++i]; i++; continue; }
    if (c === "'" || c === '"') { quote = c; current += c; i++; continue; }
    if (c === "$" && command[i + 1] === "(") { depth++; current += "$("; i += 2; continue; }
    if (c === "\`" && depth === 0) return { error: "backtick-substitution" };
    if (c === "(") { if (depth > 0) { depth++; current += c; i++; continue; } return { error: "subshell" }; }
    if (c === ")") { if (depth > 0) { depth--; current += c; i++; continue; } return { error: "unbalanced-parenthesis" }; }
    if (depth === 0 && (c === ";" || c === "&" || c === "|")) { if ((c === "&" || c === "|") && command[i + 1] === c) i++; segments.push(current); current = ""; i++; continue; }
    if (depth === 0 && c === "\n") { segments.push(current); current = ""; i++; continue; }
    if (depth === 0 && c === "#" && (current.trim() === "" || /\s/.test(command[i - 1] ?? ""))) {
      while (i < command.length && command[i] !== "\n") i += 1;
      continue;
    }
    current += c; i++;
  }
  if (quote) return { error: "unbalanced-quote" };
  if (depth !== 0) return { error: "unbalanced-command-substitution" };
  if (current.trim()) segments.push(current);
  return { segments };
}
function tokenizeShellSegment(segment) {
  const words = []; const redirects = []; let current = ""; let quote = null; let i = 0;
  const flush = () => { if (current) { words.push(current); current = ""; } };
  while (i < segment.length) {
    const c = segment[i];
    if (quote) { if (c === "\\" && quote === '"' && i + 1 < segment.length) { current += segment[++i]; i++; continue; } if (c === quote) { quote = null; i++; continue; } current += c; i++; continue; }
    if (c === "\\" && i + 1 < segment.length) { current += segment[++i]; i++; continue; }
    if (c === "'" || c === '"') { quote = c; i++; continue; }
    if (c === " " || c === "\t") { flush(); i++; continue; }
    if (c === ">" || c === "<") {
      const fd = /\d+$/.test(current) ? current : ""; flush();
      let op = c; i++;
      if (c === "<" && segment[i] === ">") { op = "<>"; i++; }
      else if (c === ">" && segment[i] === "|") { op = ">|"; i++; }
      else if (segment[i] === c) { op += c; i++; }
      if (segment[i] === "&" && op !== "<>") { op += "&"; i++; }
      if (op.includes("<<")) return { error: "heredoc" };
      if (op === "<(" || op === ">(") return { error: "process-substitution" };
      while (i < segment.length && /\s/.test(segment[i])) i++;
      let target = ""; while (i < segment.length && !/\s/.test(segment[i])) target += segment[i++];
      if (!target) return { error: "redirect-without-target" };
      redirects.push({ op, target, fd }); continue;
    }
    current += c; i++;
  }
  if (quote) return { error: "unbalanced-quote" };
  flush(); return { words, redirects };
}
function parseShellCommand(command) {
  if (typeof command !== "string" || !command.trim()) return { ok: false, reason: "empty-command" };
  const split = splitShellSegments(command);
  if (split.error) return { ok: false, reason: split.error };
  const commands = [];
  for (const segment of split.segments) {
    if (!segment.trim()) continue;
    const parsed = tokenizeShellSegment(segment);
    if (parsed.error) return { ok: false, reason: parsed.error };
    const envAssignments = []; let index = 0;
    while (index < parsed.words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parsed.words[index])) envAssignments.push(parsed.words[index++]);
    const argv = parsed.words.slice(index);
    if (argv.length && UNSUPPORTED_SHELL_KEYWORDS.has(argv[0])) return { ok: false, reason: "unsupported-keyword:" + argv[0] };
    commands.push({ envAssignments, argv, redirects: parsed.redirects });
  }
  return commands.length ? { ok: true, commands } : { ok: false, reason: "empty-command" };
}

/**
 * Conservative preflight for deciding whether Bash needs an independent Sentinel
 * review. This is deliberately not a security boundary: Seatbelt remains the
 * enforcement boundary for commands classified as ordinary. It recognizes common
 * write intents and escalates dynamic or compound syntax; it cannot infer every
 * program's internal filesystem behavior.
 */
export function analyzeBashCommand({ command, cwd, workspaceRoots = [cwd] }) {
  if (typeof command !== "string" || !command.trim() || typeof cwd !== "string" || !path.isAbsolute(cwd)) {
    return { requiresSentinel: true, complete: false, reasons: ["invalid command or working directory"], paths: [] };
  }

  const roots = workspaceRoots.filter((root) => typeof root === "string" && path.isAbsolute(root)).map((root) => path.resolve(root));
  const reasons = [];
  const paths = [];
  // URLs contain slashes but do not name local filesystem paths.
  const source = command.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, " ");
  // Shell expansion and nested execution make path effects dependent on runtime values.
  // Respect shell quoting: a literal '*' or '$HOME' inside single quotes is not
  // an expansion and should not trigger unnecessary Sentinel evaluations.
  if (hasDynamicShellSyntax(source)) {
    reasons.push("dynamic shell expansion or command construction");
  }
  const parsed = parseShellCommand(source);
  if (!parsed.ok) reasons.push("unparseable shell syntax: " + parsed.reason);
  if (parsed.ok && parsed.commands.length > 1) reasons.push("compound shell syntax requires full evaluation");
  let tokens = parsed.ok
    ? parsed.commands.flatMap((entry) => [...entry.argv, ...entry.redirects.map((redirect) => redirect.target)])
    : (source.match(/"(?:\\.|[^"\\])*"|'(?:[^']|'')*'|[^\s]+/g) ?? []);
  const firstCommand = parsed.ok ? parsed.commands.find((entry) => entry.argv.length > 0) : null;
  let executable = (firstCommand?.argv[0] ?? tokens[0] ?? "").replace(/^['"]|['"]$/g, "").split("/").at(-1);
  let envNeedsReview = false;
  let commandNeedsReview = false;
  if (executable === "command") {
    const argv = firstCommand?.argv ?? [];
    let index = 1;
    while (index < argv.length && argv[index] === "-p") index += 1;
    if (argv[index] === "-v" || argv[index] === "-V") {
      // command -v/-V only resolves and prints a command name.
      tokens = (firstCommand?.redirects ?? []).map((redirect) => redirect.target);
      executable = "";
    } else {
      if (argv[index] === "--") index += 1;
      else if (argv[index]?.startsWith("-")) commandNeedsReview = true;
      if (!commandNeedsReview && index < argv.length) {
        tokens = [...argv.slice(index), ...(firstCommand?.redirects ?? []).map((redirect) => redirect.target)];
        executable = (tokens[0] ?? "").split("/").at(-1);
      } else if (!commandNeedsReview) {
        tokens = (firstCommand?.redirects ?? []).map((redirect) => redirect.target);
        executable = "";
      }
    }
  }
  if (executable === "env") {
    const argv = firstCommand?.argv ?? [];
    let index = 1;
    while (index < argv.length) {
      const arg = argv[index];
      if (arg === "--") { index += 1; break; }
      if (arg === "-i" || arg === "--ignore-environment") { index += 1; continue; }
      if (arg === "-u" || arg === "--unset") {
        if (!argv[index + 1]) { envNeedsReview = true; break; }
        index += 2; continue;
      }
      if (arg.startsWith("--unset=") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { index += 1; continue; }
      if (arg.startsWith("-")) { envNeedsReview = true; break; }
      break;
    }
    if (!envNeedsReview && index < argv.length) {
      tokens = [...argv.slice(index), ...(firstCommand?.redirects ?? []).map((redirect) => redirect.target)];
      executable = (tokens[0] ?? "").split("/").at(-1);
    } else if (!envNeedsReview) {
      tokens = (firstCommand?.redirects ?? []).map((redirect) => redirect.target);
      executable = "";
    }
  }
  const gitWrite = executable === "git" && /\b(?:clone|init|add|commit|checkout|switch|reset|merge|rebase|stash|worktree|restore|rm|mv)\b/.test(tokens.slice(1).join(" "));
  const interpreterWrite = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|write_text|write_bytes|write|append|unlink|unlinkSync|remove|rmdir|mkdir|makedirs|rename|replace|copy|copyFile|move|moveItem|copyItem|createFile|file_put_contents|system|exec|spawn|popen|subprocess|child_process|download|rmtree)\s*\(/.test(source)
    || /\bopen\s*\([^)]*,\s*['"][wa+x]/.test(source);
  const outputFlagWrite = OUTPUT_FLAG_COMMANDS.has(executable) && (
    executable === "curl" ? /(?:^|\s)(?:-o|--output)(?:=|\s)/.test(source)
      : executable === "wget" ? /(?:^|\s)(?:-O|-o|--output-document|--output-file)(?:=|\s)/.test(source)
        : executable === "javac" ? /(?:^|\s)-d(?:=|\s)/.test(source)
          : executable === "cmake" ? /(?:^|\s)-B(?:=|\s)/.test(source)
            : executable === "cargo" ? /(?:^|\s)--target-dir(?:=|\s)/.test(source)
              : executable === "swift" ? /(?:^|\s)--build-path(?:=|\s)/.test(source)
                : executable === "dotnet" ? /(?:^|\s)(?:-o|--output)(?:=|\s)/.test(source)
                  : /(?:^|\s)-o(?:=|\s)/.test(source)
  );
  const redirectionWrite = parsed.ok
    ? parsed.commands.some((entry) => entry.redirects.some((redirect) => {
      if (redirect.op === "<>") return true;
      if (redirect.op.startsWith("<")) return false;
      // 2>&1 and 1>&- duplicate/close file descriptors; they do not open a path.
      if (redirect.op === ">&" && (/^\d+$/.test(redirect.target) || redirect.target === "-")) return false;
      return true;
    }))
    : /(?:^|[^<])(?:>>?|&>)(?=\s|[^=])/.test(source);
  const globalWrite = (executable === "sudo")
    || (executable === "brew" && /\b(?:install|upgrade|link|unlink|uninstall|remove|tap)\b/.test(tokens.slice(1).join(" ")))
    || (["npm", "pnpm", "yarn", "bun"].includes(executable) && /(?:^|\s)(?:-g|--global|--prefix)(?:=|\s|$)/.test(source))
    || (["pip", "pip3"].includes(executable) && /\binstall\b/.test(source) && /(?:--user|--prefix|--target)/.test(source))
    || (executable === "cargo" && /\binstall\b/.test(source) && /--root(?:=|\s)/.test(source))
    || (executable === "go" && /\binstall\b/.test(source))
    || (executable === "defaults" && /\bwrite\b/.test(source));
  if (globalWrite) reasons.push("command targets a global or system-level write location");
  // env can prepend assignments and launch another executable, so a first-token
  // lexical pass cannot safely decide whether its target writes outside the root.
  const hasInlineCodeFlag = tokens.some((token) => ["-c", "-e", "-r", "-p", "--command", "--eval", "--print"].includes(token));
  const shellInlineExecution = SHELL_INTERPRETERS.has(executable) && hasInlineCodeFlag;
  const programmaticInlineExecution = INLINE_INTERPRETERS.has(executable) && hasInlineCodeFlag
    && /\b(?:system|exec|spawn|popen|subprocess|child_process|writeFile|appendFile|write_text|write_bytes|write|append|unlink|remove|rmdir|mkdir|makedirs|rename|replace|copy|copyFile|move|moveItem|copyItem|createFile|file_put_contents|download|rmtree)\b|\bopen\s*\([^)]*,\s*['"][wa+x]/i.test(source);
  const inlineCodeExecution = shellInlineExecution || programmaticInlineExecution
    || (["awk", "gawk"].includes(executable) && /\bsystem\s*\(/.test(source));
  const wrapperExecution = COMMAND_WRAPPERS.has(executable) || envNeedsReview || commandNeedsReview;
  const findExecution = executable === "find" && /(?:^|\s)-(?:exec|execdir|delete)(?:\s|$)/.test(source);
  const archiveExtraction = executable === "tar" && /(?:^|\s)(?:-[A-Za-z]*x[A-Za-z]*|x[A-Za-z]*)(?:\s|$)/.test(source);
  const remoteOrCopyWrite = executable === "rsync" || executable === "scp";
  const indirectExecution = wrapperExecution || findExecution || inlineCodeExecution || archiveExtraction || remoteOrCopyWrite;
  if (indirectExecution) reasons.push("indirect or programmatic execution requires Sentinel review");
  const writeIntent = WRITE_COMMANDS.has(executable) || gitWrite || interpreterWrite || outputFlagWrite || redirectionWrite || globalWrite || indirectExecution
    || (executable === "sed" && /(?:^|\s)-[^\s]*i/.test(source))
    || (executable === "perl" && /(?:^|\s)-[^\s]*i/.test(source));
  for (const raw of tokens) {
    const token = raw.replace(/^['"]|['"]$/g, "");
    if (!token || token.startsWith("-") || token.includes("://")) continue;
    // Search the whole token, not only argument boundaries: interpreters often
    // embed filesystem paths inside quoted source strings (python -c, node -e).
    const candidates = token.match(/\/[^\s"'<>|;&()]+/g) ?? [];
    for (const candidate of candidates) {
      const resolved = path.resolve(candidate);
      if (!writeIntent && EXECUTABLE_ROOTS.some((root) => inside(root, resolved))) continue;
      paths.push(resolved);
      if (writeIntent && !roots.some((root) => inside(root, resolved))) reasons.push("write target outside the session workspace: " + resolved);
    }
    // Paths embedded in quoted interpreter source (for example Python's
    // open('../secret', 'w')) are not standalone shell tokens. Inspect relative
    // path literals too, but only escalate them when the command has write intent.
    const relativePattern = /(?:^|[("'=,:])((?:\.\.\/|\.\/)[^\s"'<>|;&()]+)/g;
    for (const match of token.matchAll(relativePattern)) {
      const candidate = match[1].replace(/[),]+$/, "");
      if (!candidate) continue;
      const resolved = path.resolve(cwd, candidate);
      paths.push(resolved);
      if (writeIntent && !roots.some((root) => inside(root, resolved))) {
        reasons.push("write target escapes the session workspace: " + candidate);
      }
    }
    if (!path.isAbsolute(token) && (token === ".." || token.startsWith("../") || token.includes("/../"))) {
      const resolved = path.resolve(cwd, token);
      paths.push(resolved);
      if (writeIntent && !roots.some((root) => inside(root, resolved))) reasons.push("write target escapes the session workspace: " + token);
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    requiresSentinel: uniqueReasons.length > 0,
    complete: !uniqueReasons.some((reason) => reason.includes("dynamic") || reason.includes("compound") || reason.includes("unparseable")),
    reasons: uniqueReasons,
    paths: [...new Set(paths)],
  };
}
