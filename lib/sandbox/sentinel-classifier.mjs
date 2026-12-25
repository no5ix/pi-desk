/**
 * Pre-execution Bash classification for Sentinel routing.
 *
 * The classifier runs BEFORE any execution. It is a routing mechanism, not
 * the security boundary: Seatbelt + the trusted launcher enforce. Anything
 * unparseable, dynamic, or plausibly reaching outside the session workspace
 * is routed to Sentinel; only plain, workspace-relative commands stay in
 * the sandbox. No post-failure unsandboxed retry exists anywhere.
 */
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh"]);
const PRIVILEGE = new Set(["sudo", "su", "doas", "pkexec", "runuser"]);
const NETWORK = new Set(["curl", "wget", "nc", "ncat", "netcat", "telnet", "ssh", "scp", "sftp", "ftp", "rsync", "dig", "nslookup", "host"]);
const SAFE_ABSOLUTE = [/^\/dev\/(null|stdout|stderr|tty|zero|full)$/, /^\/usr\/(local\/)?(bin|sbin)\//, /^\/bin\//, /^\/sbin\//, /^\/tmp\/pi(\/|$)/];
const UNSUPPORTED_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function", "time", "coproc", "{", "}", "!" ]);

function baseName(p) { return p.split("/").pop() || p; }

/** Split into top-level segments on ; & | ( ) honoring quotes and $(...) nesting. Returns null on unbalanced input. */
function splitSegments(command) {
  const segments = []; let cur = ""; let quote = null; let depth = 0; let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (quote) {
      cur += c;
      if (c === "\\" && quote === '"' && i + 1 < command.length) { cur += command[++i]; }
      else if (c === quote) quote = null;
      i++; continue;
    }
    if (c === "\\" && i + 1 < command.length) { cur += c + command[++i]; i++; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; i++; continue; }
    if (c === "$" && command[i + 1] === "(") { depth++; cur += "$("; i += 2; continue; }
    if (c === "`" && depth === 0) return { unsupported: "backtick-substitution" };
    if (c === "(" ) { if (depth > 0) { depth++; cur += c; i++; continue; } return { unsupported: "subshell" }; }
    if (c === ")") { if (depth > 0) { depth--; cur += c; i++; continue; } return { unsupported: "unbalanced-paren" }; }
    if (depth === 0 && (c === ";" || c === "&" || c === "|")) {
      // && || are one operator; single & / | still split.
      if ((c === "&" || c === "|") && command[i + 1] === c) i++;
      segments.push(cur); cur = ""; i++; continue;
    }
    if (depth === 0 && c === "\n") { segments.push(cur); cur = ""; i++; continue; }
    if (depth === 0 && c === "#" && (cur.trim() === "")) { break; } // comment to end
    cur += c; i++;
  }
  if (quote) return { unsupported: "unbalanced-quote" };
  if (depth !== 0) return { unsupported: "unbalanced-substitution" };
  if (cur.trim()) segments.push(cur);
  return { segments };
}

/** Tokenize one segment into words, separating redirections. */
function tokenize(segment) {
  const words = []; const redirects = []; let cur = ""; let quote = null; let i = 0;
  const flush = () => { if (cur) { words.push(cur); cur = ""; } };
  while (i < segment.length) {
    const c = segment[i];
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < segment.length) { cur += segment[++i]; i++; continue; }
      if (c === quote) { quote = null; i++; continue; }
      cur += c; i++; continue;
    }
    if (c === "\\" && i + 1 < segment.length) { cur += segment[++i]; i++; continue; }
    if (c === "'" || c === '"') { quote = c; i++; continue; }
    if (c === " " || c === "\t") { flush(); i++; continue; }
    if (c === ">" || c === "<") {
      const fd = /\d+$/.test(cur) ? cur : "";
      flush();
      let op = c; i++;
      if (segment[i] === c) { op += c; i++; }
      if (segment[i] === "&") { op += "&"; i++; }
      if (op.includes("<<")) return { unsupported: "heredoc" };
      if (op === "<(" || op === ">(") return { unsupported: "process-substitution" };
      while (i < segment.length && /\s/.test(segment[i])) i++;
      let target = "";
      while (i < segment.length && !/\s/.test(segment[i])) { target += segment[i++]; }
      if (!target) return { unsupported: "redirect-without-target" };
      redirects.push({ op, target, fd });
      continue;
    }
    cur += c; i++;
  }
  if (quote) return { unsupported: "unbalanced-quote" };
  flush();
  return { words, redirects };
}

function isOutsidePath(target, cwd) {
  if (target.startsWith("~/" ) || target === "~") return true;
  if (!target.startsWith("/")) {
    const parts = target.split("/"); let depth = 0;
    for (const part of parts) { if (part === "..") depth++; else if (part && part !== ".") depth = Math.max(0, depth - 1); }
    return depth > 0;
  }
  if (SAFE_ABSOLUTE.some((re) => re.test(target))) return false;
  return !(target === cwd || target.startsWith(cwd + "/"));
}

export function parseShellCommand(command) {
  if (typeof command !== "string" || !command.trim()) return { ok: false, reason: "empty-command" };
  const split = splitSegments(command);
  if (split.unsupported) return { ok: false, reason: split.unsupported };
  const commands = [];
  for (const segment of split.segments) {
    if (!segment.trim()) continue;
    const tok = tokenize(segment);
    if (tok.unsupported) return { ok: false, reason: tok.unsupported };
    const { words, redirects } = tok;
    if (words.length === 0) continue;
    const envAssignments = [];
    let idx = 0;
    while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx])) { envAssignments.push(words[idx]); idx++; }
    const argv = words.slice(idx);
    if (argv.length === 0) { commands.push({ envAssignments, argv, redirects }); continue; }
    if (UNSUPPORTED_KEYWORDS.has(argv[0])) return { ok: false, reason: "unsupported-keyword:" + argv[0] };
    commands.push({ envAssignments, argv, redirects });
  }
  if (commands.length === 0) return { ok: false, reason: "empty-command" };
  return { ok: true, commands };
}

export function classifyBashCommand(command, { cwd } = {}) {
  const parsed = parseShellCommand(command);
  if (!parsed.ok) return { route: "sentinel", reason: "unparseable:" + parsed.reason, analysisComplete: false, features: [parsed.reason] };
  const features = [];
  const normalizedCwd = typeof cwd === "string" && cwd ? cwd.replace(/\/$/, "") : "";
  for (const cmd of parsed.commands) {
    const text = cmd.argv.join(" ");
    if (/\$\(|\$\{|\$[A-Za-z_{]/.test(text) || /\$\(\(/.test(text)) features.push("variable-expansion");
    if (/`/.test(text)) features.push("command-substitution");
    for (const assign of cmd.envAssignments) {
      const value = assign.slice(assign.indexOf("=") + 1);
      if (/\$/.test(value)) features.push("dynamic-env-assignment");
      if (value.startsWith("/") && normalizedCwd && isOutsidePath(value, normalizedCwd)) features.push("env-outside-path");
    }
    const exe = baseName(cmd.argv[0]);
    if (SHELLS.has(exe)) return { route: "sentinel", reason: "nested-shell", analysisComplete: true, features: [...features, "nested-shell"] };
    if (exe === "exec" || exe === "env" || exe === "xargs") return { route: "sentinel", reason: "indirect-execution", analysisComplete: true, features: [...features, "indirect-execution"] };
    if (PRIVILEGE.has(exe)) return { route: "sentinel", reason: "privilege-escalation", analysisComplete: true, features: [...features, "privilege"] };
    if (NETWORK.has(exe)) return { route: "sentinel", reason: "network-access", analysisComplete: true, features: [...features, "network"] };
    if ((exe === "node" || exe === "python" || exe === "python3" || exe === "ruby" || exe === "perl") && cmd.argv.slice(1).some((a) => ["-e", "-c", "--eval", "-m"].includes(a))) {
      return { route: "sentinel", reason: "inline-code-execution", analysisComplete: true, features: [...features, "inline-code"] };
    }
    if (exe === "git") {
      const sub = cmd.argv[1];
      if (["push", "fetch", "pull", "clone", "remote", "ls-remote"].includes(sub)) return { route: "sentinel", reason: "git-remote", analysisComplete: true, features: [...features, "git-remote"] };
    }
    if (["npm", "pnpm", "yarn", "bun"].includes(exe) && cmd.argv.slice(1).some((a) => ["install", "add", "publish", "ci"].includes(a))) {
      return { route: "sentinel", reason: "package-install", analysisComplete: true, features: [...features, "package-install"] };
    }
    if (cmd.argv[0].endsWith(".sh")) return { route: "sentinel", reason: "script-invocation", analysisComplete: true, features: [...features, "script"] };
    for (const arg of cmd.argv.slice(1)) {
      if (normalizedCwd && (arg.startsWith("/") || arg.startsWith("~/")) && isOutsidePath(arg, normalizedCwd)) {
        return { route: "sentinel", reason: "outside-path", analysisComplete: true, features: [...features, "outside-path"] };
      }
    }
    for (const r of cmd.redirects) {
      if (normalizedCwd && (r.target.startsWith("/") || r.target.startsWith("~/")) && isOutsidePath(r.target, normalizedCwd)) {
        return { route: "sentinel", reason: "outside-redirect", analysisComplete: true, features: [...features, "outside-redirect"] };
      }
      if (r.target.startsWith("../")) return { route: "sentinel", reason: "parent-redirect", analysisComplete: true, features: [...features, "parent-redirect"] };
    }
    if (features.includes("variable-expansion")) {
      // Expansion can construct paths/commands dynamically; only route when combined with a write-ish or unknown exe? Conservative: route.
      return { route: "sentinel", reason: "dynamic-expansion", analysisComplete: false, features };
    }
  }
  return { route: "sandbox", reason: "workspace-local", analysisComplete: true, features };
}
