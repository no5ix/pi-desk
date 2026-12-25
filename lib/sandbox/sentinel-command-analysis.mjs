import path from "node:path";

const EXECUTABLE_ROOTS = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/local/bin", "/opt/homebrew/bin"];

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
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
  if (/(\$[({A-Za-z_]|\x60|\$\(|<\(|>\(|\*|\?|\[[^\]]*\]|\~(?:\/|\b))/.test(source)) {
    reasons.push("dynamic shell expansion or command construction");
  }
  // Without a full shell AST, compound control flow is treated as incomplete.
  if (/(?:&&|\|\||[;|]|\n)/.test(source)) reasons.push("compound shell syntax requires full evaluation");

  const tokens = source.match(/"(?:\\.|[^"\\])*"|'(?:[^']|'')*'|[^\s]+/g) ?? [];
  const executable = (tokens[0] ?? "").replace(/^['"]|['"]$/g, "").split("/").at(-1);
  const writeCommands = new Set(["touch", "mkdir", "rmdir", "rm", "mv", "cp", "install", "tee", "chmod", "chown", "ln", "truncate", "dd", "mkfifo"]);
  const gitWrite = executable === "git" && /\b(?:clone|init|add|commit|checkout|switch|reset|merge|rebase|stash|worktree|restore|rm|mv)\b/.test(tokens.slice(1).join(" "));
  const interpreterWrite = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|write_text|write_bytes|unlink|unlinkSync|remove|rmdir|mkdir|rename|replace)\s*\(/.test(source)
    || /\bopen\s*\([^)]*,\s*['"][wa+x]/.test(source);
  const outputFlagWrite = /(?:^|\s)(?:-o|--output|-O|--output-document)(?:=|\s)/.test(source);
  const redirectionWrite = /(?:^|[^<])(?:>>?|&>)(?=\s|[^=])/.test(source);
  const globalWrite = (executable === "sudo")
    || (executable === "brew" && /\b(?:install|upgrade|link|unlink|uninstall|remove|tap)\b/.test(tokens.slice(1).join(" ")))
    || (["npm", "pnpm", "yarn", "bun"].includes(executable) && /(?:^|\s)(?:-g|--global|--prefix)(?:=|\s|$)/.test(source))
    || (["pip", "pip3"].includes(executable) && /\binstall\b/.test(source) && /(?:--user|--prefix)/.test(source))
    || (["cargo", "go"].includes(executable) && /\binstall\b/.test(source))
    || (executable === "defaults" && /\bwrite\b/.test(source));
  if (globalWrite) reasons.push("command targets a global or system-level write location");
  // env can prepend assignments and launch another executable, so a first-token
  // lexical pass cannot safely decide whether its target writes outside the root.
  const indirectExecution = executable === "env" || executable === "xargs" || executable === "exec";
  if (indirectExecution) reasons.push("indirect command execution requires Sentinel review");
  const writeIntent = writeCommands.has(executable) || gitWrite || interpreterWrite || outputFlagWrite || redirectionWrite || globalWrite || indirectExecution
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
    complete: !uniqueReasons.some((reason) => reason.includes("dynamic") || reason.includes("compound")),
    reasons: uniqueReasons,
    paths: [...new Set(paths)],
  };
}
