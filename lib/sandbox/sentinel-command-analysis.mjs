import path from "node:path";

const EXECUTABLE_ROOTS = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/local/bin", "/opt/homebrew/bin"];

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

/**
 * Conservative preflight for deciding whether Bash needs an independent Sentinel
 * review. This is deliberately not a security boundary: Seatbelt remains the
 * enforcement boundary for commands classified as ordinary. Any syntax whose
 * effects cannot be established statically is escalated rather than called safe.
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
  const scriptRunners = new Set(["npm", "pnpm", "yarn", "bun", "make", "just", "task", "python", "python3", "node", "deno", "ruby", "perl", "bash", "sh", "zsh", "fish", "swift", "cargo", "xcodebuild"]);
  if (scriptRunners.has(executable) || /\.(?:sh|command|py|js|mjs|cjs|ts)$/.test(executable ?? "")) {
    reasons.push("script or build runner may execute nested commands");
  }
  for (const raw of tokens) {
    const token = raw.replace(/^['"]|['"]$/g, "");
    if (!token || token.startsWith("-") || token.includes("://")) continue;
    if (/\.(?:sh|command|py|js|mjs|cjs|ts)$/.test(token) || token.startsWith("./")) {
      reasons.push("script or build runner may execute nested commands");
    }
    // Search the whole token, not only argument boundaries: interpreters often
    // embed filesystem paths inside quoted source strings (python -c, node -e).
    const candidates = token.match(/\/[^\s"'<>|;&()]+/g) ?? [];
    for (const candidate of candidates) {
      const resolved = path.resolve(candidate);
      if (EXECUTABLE_ROOTS.some((root) => inside(root, resolved))) continue;
      paths.push(resolved);
      if (!roots.some((root) => inside(root, resolved))) reasons.push("absolute path outside the session workspace: " + resolved);
    }
    if (!path.isAbsolute(token) && (token === ".." || token.startsWith("../") || token.includes("/../"))) {
      const resolved = path.resolve(cwd, token);
      paths.push(resolved);
      if (!roots.some((root) => inside(root, resolved))) reasons.push("relative path escapes the session workspace: " + token);
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    requiresSentinel: uniqueReasons.length > 0,
    complete: !uniqueReasons.some((reason) => reason.includes("dynamic") || reason.includes("compound") || reason.includes("script or build runner")),
    reasons: uniqueReasons,
    paths: [...new Set(paths)],
  };
}
