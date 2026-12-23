// Narrow Git-over-SSH policy for strict sandbox sessions.
import path from "node:path";
const REPOSITORY_PATH = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/;
export function parseGitSshArguments(args) {
  if (!Array.isArray(args) || args.length < 2 || args.length > 32) throw new Error("invalid Git SSH argument list");
  let host = null, remoteCommand = null;
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i];
    if (["-T", "-q", "-4", "-6"].includes(value)) continue;
    if (value === "-o") { if (args[++i] !== "SendEnv=GIT_PROTOCOL") throw new Error("unsupported SSH option"); continue; }
    if (value === "-p") { if (args[++i] !== "22") throw new Error("only GitHub SSH port 22 is permitted"); continue; }
    if (value.startsWith("-")) throw new Error("unsupported SSH option");
    if (host === null) host = value;
    else if (remoteCommand === null) remoteCommand = value;
    else throw new Error("unexpected extra SSH argument");
  }
  if (host !== "git@github.com" && host !== "github.com") throw new Error("strict Git transport currently permits github.com only");
  const match = /^(git-upload-pack|git-receive-pack) '([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?)'$/.exec(remoteCommand ?? "");
  if (!match || !REPOSITORY_PATH.test(match[2])) throw new Error("only Git upload-pack and receive-pack for a GitHub repository are permitted");
  return { host: "github.com", user: "git", service: match[1], repositoryPath: match[2], remoteCommand };
}
export function buildGitHubSshArguments(request, home) {
  if (!request || request.host !== "github.com" || request.user !== "git"
    || !["git-upload-pack", "git-receive-pack"].includes(request.service)
    || !REPOSITORY_PATH.test(request.repositoryPath ?? "")) throw new Error("invalid GitHub transport request");
  const knownHosts = path.join(home, ".ssh", "known_hosts");
  return ["-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "UpdateHostKeys=no", "-o", "UserKnownHostsFile=" + knownHosts,
    "-o", "GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts", "-o", "ForwardAgent=no",
    "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
    "-o", "ProxyCommand=none", "-o", "ProxyJump=none", "git@github.com", request.remoteCommand];
}

/**
 * Host-side validation of SSH_AUTH_SOCK before the trusted launcher hands it
 * to /usr/bin/ssh. macOS launchd creates its socket at
 * /var/run/com.apple.launchd.<id>/Listeners with mode 0666, inside a parent
 * directory owned by the user with no group/other access - so 0666 is safe
 * only when the parent directory is private to the user. Accept: socket type,
 * owned by the current uid, parent directory owned by the uid with no
 * group/other access bits. Reject everything else (a world-writable parent, a
 * foreign owner, a non-socket, a socket in a shared directory).
 */
export function validateSshAuthSock(sockPath, lstat, uid = process.getuid?.()) {
  if (typeof sockPath !== "string" || !sockPath.startsWith("/")) throw new Error("SSH_AUTH_SOCK is not an absolute path");
  const st = lstat(sockPath);
  if (!st.isSocket?.()) throw new Error("SSH_AUTH_SOCK is not a socket");
  if (uid !== undefined && st.uid !== uid) throw new Error("SSH_AUTH_SOCK is owned by a different user");
  const parent = sockPath.slice(0, sockPath.lastIndexOf("/")) || "/";
  const pst = lstat(parent);
  if (!pst.isDirectory?.() || pst.isSymbolicLink?.()) throw new Error("SSH_AUTH_SOCK parent is not a real directory");
  if (uid !== undefined && pst.uid !== uid) throw new Error("SSH_AUTH_SOCK parent is owned by a different user");
  if ((pst.mode & 0o077) !== 0) throw new Error("SSH_AUTH_SOCK parent directory is accessible to group or others");
  return sockPath;
}
