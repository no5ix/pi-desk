#!/usr/bin/env node
/**
 * Trusted host-side per-session launcher.
 *
 * Started by bin/runtime.mjs as a sibling of the normal, unsandboxed runtime.
 * It is the only process that creates per-session executors and launches
 * session-owned subprocesses through sandbox-exec. Runtime integrations and
 * their generic subprocesses never use this service.
 *
 * The socket API is deliberately narrow: a child launch requires a live,
 * host-issued session capability and always uses that session's immutable
 * profile. Requests cannot supply a profile, shell mode, or alternate root.
 */
import { spawn, execFile } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A foreground runtime may disappear while this detached launcher is still
// observing its owner. Do not let a closed terminal pipe crash the broker.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (error?.code !== "EPIPE" && error?.code !== "ERR_STREAM_DESTROYED") process.emitWarning(error);
  });
}
import { parseGitSshArguments, buildGitHubSshArguments } from "../lib/sandbox/git-transport-policy.mjs";
import { buildSessionSecurityContext, buildSessionSeatbeltLayer, buildSessionGitSeatbeltLayer, buildSessionGitTransportSeatbeltLayer, ensureSessionTempDir, cleanupSessionTempDir, SESSION_TEMP_ROOT } from "../lib/sandbox/session-context.mjs";
import { validateGitCommand } from "../lib/sandbox/git-command-policy.mjs";
import { gitBrokerRefusal, gitBrokerAuthorized } from "../lib/sandbox/git-broker-auth.mjs";
import { validateInspectRequest, INSPECT_MAX_OUTPUT_BYTES, INSPECT_TIMEOUT_MS } from "../lib/sandbox/inspect-command-policy.mjs";
import { pushPreflightBlockMessage } from "../lib/sandbox/git-push-preflight.mjs";
import { isSafeSessionId } from "../lib/sandbox/session-protocol.mjs";
import { cleanupStaleSessionGitSockets } from "../lib/sandbox/git-socket-cleanup.mjs";
import { checkProfileSyntax, readBrokerSnapshotParts, materializeBrokerSnapshotFiles } from "../lib/sandbox/launch.mjs";
import { canonicalPath } from "../lib/sandbox/core.mjs";

const GIT_TRANSPORT_SOURCE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "git-transport.mjs");
let gitTransportScriptPath = GIT_TRANSPORT_SOURCE_PATH;

const [socketPath, workerPidText, childProfileDir, childProfilePathArg, gitHookDirArg, scratchRootArg] = process.argv.slice(2);
const workerPid = Number(workerPidText);
let token = "";
try {
  const bootstrap = JSON.parse(readFileSync(3, "utf8"));
  token = typeof bootstrap.token === "string" ? bootstrap.token : "";
} catch {} finally {
  try { closeSync(3); } catch {}
}
if (!socketPath || !token || !childProfileDir || !childProfilePathArg || !Number.isSafeInteger(workerPid) || workerPid <= 0) {
  process.stderr.write("pi-desk child launcher: invalid startup configuration\n");
  process.exit(64);
}
if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")) {
  process.stderr.write("pi-desk child launcher: restrictive Seatbelt backend is unavailable\n");
  process.exit(70);
}
let canonicalChildProfileDir;
let canonicalProfilePath;
let canonicalGitHookDir;
try {
  canonicalChildProfileDir = realpathSync(childProfileDir);
  if (canonicalChildProfileDir !== path.resolve(childProfileDir)) throw new Error("profile directory path must not traverse symlinks");
  const profileDirStat = statSync(canonicalChildProfileDir);
  const requestedProfilePath = path.resolve(childProfilePathArg);
  canonicalProfilePath = realpathSync(requestedProfilePath);
  const profileStat = statSync(canonicalProfilePath);
  if (!profileDirStat.isDirectory() || (profileDirStat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && profileDirStat.uid !== process.getuid())) throw new Error("profile directory ownership or permissions are not private");
  if (canonicalProfilePath !== requestedProfilePath || path.dirname(canonicalProfilePath) !== canonicalChildProfileDir || !profileStat.isFile() || (profileStat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && profileStat.uid !== process.getuid()) || profileStat.size > 1024 * 1024) throw new Error("profile file ownership, location, size, or permissions are invalid");
  const profileSource = readFileSync(canonicalProfilePath, "utf8");
  if (!profileSource.startsWith("(version 1)") || !profileSource.includes("(deny file-read*")) throw new Error("host-only child profile is invalid");
  const requestedHookDir = path.resolve(gitHookDirArg);
  canonicalGitHookDir = realpathSync(requestedHookDir);
  const hookDirStat = statSync(canonicalGitHookDir);
  const hookStat = statSync(path.join(canonicalGitHookDir, "pre-push"));
  if (canonicalGitHookDir !== requestedHookDir || !hookDirStat.isDirectory() || (hookDirStat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && hookDirStat.uid !== process.getuid()) || !hookStat.isFile() || (hookStat.mode & 0o222) !== 0 || (typeof process.getuid === "function" && hookStat.uid !== process.getuid())) throw new Error("Git hook directory ownership or permissions are invalid");
  // Git transport runs with a session capability and access to the trusted
  // launcher socket. Snapshot the script into the host-owned hook directory so
  // a writable project checkout cannot replace code that receives that capability.
  const trustedTransportPath = path.join(canonicalGitHookDir, "git-transport.mjs");
  copyFileSync(GIT_TRANSPORT_SOURCE_PATH, trustedTransportPath, fsConstants.COPYFILE_EXCL);
  chmodSync(trustedTransportPath, 0o400);
  const transportStat = statSync(trustedTransportPath);
  if (!transportStat.isFile() || (transportStat.mode & 0o222) !== 0 || (typeof process.getuid === "function" && transportStat.uid !== process.getuid())) {
    throw new Error("Git transport snapshot ownership or permissions are invalid");
  }
  gitTransportScriptPath = trustedTransportPath;
} catch {
  process.stderr.write("pi-desk child launcher: host-only profile directory is unavailable\n");
  process.exit(70);
}
const canonicalScratchRoot = (() => {
  try { return realpathSync(scratchRootArg); } catch { return null; }
})();
// The agent dir whose real credential/config files the broker copies mirror.
// Passed by the runtime supervisor in this process's environment. The runtime
// consumes owner-only broker copies; broker-refresh re-snapshots them into
// <agentDir>/pi-web/sandbox-broker/ through this trusted sibling. Session executors
// never receive the host broker fd or write capability.
const brokerAgentDir = (() => {
  const raw = typeof process.env.PI_DESK_SANDBOX_AGENT_DIR === "string" ? process.env.PI_DESK_SANDBOX_AGENT_DIR.trim() : "";
  if (!raw || !path.isAbsolute(raw)) return null;
  try {
    const resolved = realpathSync(raw);
    if (!statSync(resolved).isDirectory()) return null;
    return resolved;
  } catch {
    return null;
  }
})();
function refreshBrokerCopies(socket) {
  if (!brokerAgentDir) {
    writeFrame(socket, { type: "error", message: "broker refresh is unavailable: the agent dir is not configured for this launcher" });
    socket.end();
    return;
  }
  try {
    // Exactly the files the spawn brokered (auth.json, models.json, mcp.json,
    // mcp-auth.json), re-read from the real agent dir as the host user, and
    // re-minted with the same 0700/0600 modes. No new data class crosses the
    // boundary: this is the sanctioned broker channel, kept current.
    const parts = readBrokerSnapshotParts(brokerAgentDir);
    materializeBrokerSnapshotFiles(brokerAgentDir, parts);
    writeFrame(socket, { type: "broker-refreshed", parts });
  } catch (error) {
    writeFrame(socket, { type: "error", message: "broker refresh failed: " + (error instanceof Error ? error.message : String(error)) });
  }
  socket.end();
}
const BIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const SESSION_EXECUTOR_PATH = path.join(BIN_DIR, "session-executor.mjs");
const GIT_COMMAND_SCRIPT = path.join(BIN_DIR, "git-command.mjs");
// Live per-session executors by launcher capability: a `start` request can run
// under a session's own profile only with the capability the launcher handed
// to that session's registry lease. Capabilities are 256-bit random, never
// enter process.env, and die with the executor's lease.
const ownedGitSocketPaths = new Set();
const sessionsByCapability = new Map();
const sessionsById = new Map();
// Worktree ownership belongs to the logical worker session, not its ephemeral
// executor capability: policy changes retire and replace executors mid-session.
const worktreesBySessionId = new Map();
function insideRoot(root, target) {
  if (target === root) return true;
  return target.startsWith(root + path.sep);
}
// `connection` is the per-request lease object from handle(): the spawned
// executor is bound to it, so lease close / worker death terminate it.
async function launchSessionExecutor(socket, message, connection) {
  const sessionId = message.sessionId;
  if (!isSafeSessionId(sessionId)) {
    writeFrame(socket, { type: "error", message: "invalid session id for executor launch" });
    socket.end();
    return;
  }
  if (sessionsById.has(sessionId)) {
    // One executor per logical worker session, enforced host-side: a second
    // registration for a live session is refused, never silently duplicated.
    writeFrame(socket, { type: "error", message: "this session already has a sandbox executor" });
    socket.end();
    return;
  }
  const raw = message.context;
  if (!raw || typeof raw !== "object" || typeof raw.workspace !== "string") {
    writeFrame(socket, { type: "error", message: "executor request requires a session context" });
    socket.end();
    return;
  }
  if (!canonicalScratchRoot) {
    writeFrame(socket, { type: "error", message: "executor launch requires the scratch root" });
    socket.end();
    return;
  }
  // The context is REBUILT host-side from raw material: the launcher never trusts
  // pre-canonicalized roots from the wire, and canonicalizes/validates here.
  const built = buildSessionSecurityContext({
    sessionId,
    cwd: raw.workspace,
    agentDir: process.env.PI_DESK_SANDBOX_AGENT_DIR,
    permissionSettings: raw.permissionSettings && typeof raw.permissionSettings === "object"
      ? { writableRoots: raw.permissionSettings.writableRoots, denyRead: raw.permissionSettings.denyRead }
      : {},
    foreignRoots: Array.isArray(raw.foreignRoots) ? raw.foreignRoots : [],
    scratch: canonicalScratchRoot,
    protectedWriteRoots: [
      socketPath,
      canonicalChildProfileDir,
      canonicalGitHookDir,
      path.join(canonicalScratchRoot, "delegate-agent"),
      ...(brokerAgentDir ? [path.join(brokerAgentDir, "pi-web", "sandbox-broker")] : []),
    ],
  });
  if (!built.ok) {
    writeFrame(socket, { type: "error", message: "session context refused: " + built.errors.join("; ") });
    socket.end();
    return;
  }
  const context = built.context;
  // No startup-time project-root ceiling applies here. This request is accepted
  // only over the launcher's private authenticated channel and its workspace
  // comes from the trusted host SessionExecutorRegistry, not model/tool input.
  // buildSessionSecurityContext canonicalizes and validates the actual directory;
  // the resulting profile grants only this session's workspace and explicit
  // Settings -> Permissions writableRoots.
  let tempDir;
  let gitSocketPath;
  let sockDir;
  // The RPC socket and profile files are generation-owned. A logical session can
  // rotate its executor while the previous child is still exiting; reusing a
  // session-id-only socket path lets the old generation unlink the new generation's endpoint.
  const generation = randomBytes(8).toString("hex");
  const execSocket = path.join(canonicalScratchRoot, "sock", "sess-" + sessionId + "-" + generation + ".sock");
  const gitExecutablePath = await resolveGitExecutablePath();
  const gitBinaryPaths = await resolveGitBinaryPaths(gitExecutablePath);
  const profilePath = path.join(canonicalChildProfileDir, "session-" + sessionId + "-" + generation + ".sb");
  const gitProfilePath = path.join(canonicalChildProfileDir, "session-git-" + sessionId + "-" + generation + ".sb");
  const transportProfilePath = path.join(canonicalChildProfileDir, "session-git-transport-" + sessionId + "-" + generation + ".sb");
  let transportSshAuthSocketRealPath = null;
  let transportKnownHostsPath = null;
  let transportKnownHostsRealPath = null;
  const tokenPath = path.join(canonicalChildProfileDir, "session-token-" + sessionId + ".json");
  const sessionCapability = randomBytes(32).toString("hex");
  try {
    tempDir = ensureSessionTempDir(context.privateTempDir);
    context.privateTempDir = tempDir;
    gitSocketPath = path.join(tempDir, "git-" + generation + ".sock");
    ownedGitSocketPaths.add(gitSocketPath);
    sockDir = path.join(canonicalScratchRoot, "sock");
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    const baseProfile = readFileSync(canonicalProfilePath, "utf8");
    const profileText = baseProfile + buildSessionSeatbeltLayer(context, {
      sessionSocketPath: execSocket,
      gitShimPath: path.join(BIN_DIR, "git"),
      gitBinaryPaths,
      gitSocketPath,
    });
    writeFileSync(profilePath, profileText, { encoding: "utf8", mode: 0o400, flag: "wx" });
    checkProfileSyntax(profilePath);
    let gitProfileText = profileText;
    const gitCommonDir = await resolveSessionGitCommonDir(context.workspace, gitExecutablePath) ?? path.join(context.workspace, ".git");
    gitProfileText += buildSessionGitSeatbeltLayer(context, gitCommonDir, {
      gitBinaryPaths: await resolveGitBrokerBinaryPaths(gitExecutablePath),
      childLauncherSocketPath: socketPath,
      sessionSocketPath: execSocket,
      gitSocketPath,
      gitTransportScriptPath,
      gitTransportScriptRoot: canonicalGitHookDir,
    });
    writeFileSync(gitProfilePath, gitProfileText, { encoding: "utf8", mode: 0o400, flag: "wx" });
    checkProfileSyntax(gitProfilePath);

    // SSH is launched by this trusted host process because it needs the user's
    // agent socket. The SSH process itself still gets a per-session Seatbelt
    // profile: no project writes, no Git/launcher sockets, and only the exact
    // SSH-agent socket plus known_hosts file are reopened.
    if (process.env.SSH_AUTH_SOCK) {
      try {
        transportSshAuthSocketRealPath = canonicalPath(process.env.SSH_AUTH_SOCK);
        transportKnownHostsPath = process.env.HOME ? path.join(process.env.HOME, ".ssh", "known_hosts") : null;
        if (!transportKnownHostsPath) throw new Error("host HOME is unavailable for known-hosts verification");
        const sshDirectoryPath = path.dirname(transportKnownHostsPath);
        const sshDirectoryStat = lstatSync(sshDirectoryPath);
        if (sshDirectoryStat.isSymbolicLink() || !sshDirectoryStat.isDirectory()
          || (typeof process.getuid === "function" && sshDirectoryStat.uid !== process.getuid())
          || (sshDirectoryStat.mode & 0o022) !== 0) {
          throw new Error("host .ssh directory ownership or permissions are invalid");
        }
        const knownHostsStat = lstatSync(transportKnownHostsPath);
        if (knownHostsStat.isSymbolicLink() || !knownHostsStat.isFile()
          || (typeof process.getuid === "function" && knownHostsStat.uid !== process.getuid())
          || (knownHostsStat.mode & 0o022) !== 0) {
          throw new Error("host known_hosts file ownership or permissions are invalid");
        }
        transportKnownHostsRealPath = canonicalPath(transportKnownHostsPath);
        const sshDirectoryRealPath = canonicalPath(path.dirname(transportKnownHostsPath));
        if (!insideRoot(sshDirectoryRealPath, transportKnownHostsRealPath)) {
          throw new Error("host known_hosts file resolves outside the user's .ssh directory");
        }
        const transportProfileText = baseProfile + buildSessionSeatbeltLayer(context)
          + buildSessionGitTransportSeatbeltLayer(context, {
            sshAuthSocket: process.env.SSH_AUTH_SOCK,
            knownHostsPath: transportKnownHostsPath,
            sessionSocketPath: execSocket,
            gitSocketPath,
            childLauncherSocketPath: socketPath,
          });
        writeFileSync(transportProfilePath, transportProfileText, { encoding: "utf8", mode: 0o400, flag: "wx" });
        checkProfileSyntax(transportProfilePath, "/usr/bin/ssh", ["-F", "/dev/null", "-V"]);
      } catch (transportError) {
        try { unlinkSync(transportProfilePath); } catch {}
        process.stderr.write("[child-launcher] session SSH transport disabled: "
          + (transportError instanceof Error ? transportError.message : String(transportError)) + "\n");
      }
    }
  } catch (error) {
    try { unlinkSync(profilePath); } catch {}
    try { unlinkSync(gitProfilePath); } catch {}
    try { unlinkSync(transportProfilePath); } catch {}
    writeFrame(socket, { type: "error", message: "session profile refused: " + (error instanceof Error ? error.message : String(error)) });
    socket.end();
    return;
  }
  const execToken = randomBytes(32).toString("hex");
  // The Git broker's per-session bearer. Seatbelt has no operation over a Unix
  // socket connect, and every session runs as this uid, so reaching a broker
  // socket path is not by itself proof of ownership: measured, a process in one
  // strict session connected to two other live sessions' broker sockets after
  // listing /tmp/pi/sessions (whose directories and socket names are readable by
  // design). The broker therefore requires this bearer on every command and
  // compares it in constant time.
  //
  // Visibility, stated exactly (the launcher integration test asserts each half):
  //  - The owning session sees it: it is in the executor's environment and every
  //    Bash child inherits it, so a command in the owning session can print it.
  //  - A foreign strict session must not be able to read it out of the owning
  //    session's process environment. Measured on macOS 27.3, KERN_PROCARGS2
  //    (what `ps eww` reads) returns argc + execfile with argv and env redacted
  //    for every pid, same-uid included; the session profile is allow-default,
  //    so this redaction is the kernel's own privacy policy, not Seatbelt's.
  //    The token is written to no file and is carried in no launch response.
  //  - Consequence: the bearer's strength is bounded by the OS's process-env
  //    privacy. If a macOS version ever returns real env strings cross-process,
  //    the harness's env-inspection test fails loudly and the broker must add
  //    OS peer credentials (getpeereid + registered session pid ancestry).
  const gitToken = randomBytes(32).toString("hex");
  let tokenFd;
  let child;
  try {
    writeFileSync(tokenPath, JSON.stringify({ token: execToken }), { encoding: "utf8", mode: 0o600, flag: "wx" });
    tokenFd = openSync(tokenPath, "r");
    child = spawn("/usr/bin/sandbox-exec", [
      "-f", profilePath,
      process.execPath, SESSION_EXECUTOR_PATH,
      execSocket, String(workerPid), tempDir, context.workspace,
    ], {
      cwd: context.workspace,
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: context.privateTempDir,
        TMPDIR: context.privateTempDir,
        TMP: context.privateTempDir,
        TEMP: context.privateTempDir,
        PI_DESK_GIT_COMMAND_SOCKET: gitSocketPath,
        PI_DESK_GIT_COMMAND_TOKEN: gitToken,
        PI_DESK_GIT_COMMAND_SCRIPT: GIT_COMMAND_SCRIPT,
        PI_DESK_GIT_COMMAND_SHIM_DIR: BIN_DIR,
        PI_DESK_GIT_COMMAND_NODE: process.execPath,
        PI_DESK_SESSION_SANDBOX_ACTIVE: "1",
      },
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe", tokenFd],
    });
  } catch (error) {
    if (tokenFd !== undefined) { try { closeSync(tokenFd); } catch {} }
    try { unlinkSync(tokenPath); } catch {}
    try { unlinkSync(profilePath); } catch {}
    try { unlinkSync(gitProfilePath); } catch {}
    try { unlinkSync(transportProfilePath); } catch {}
    writeFrame(socket, { type: "error", message: "session executor spawn failed: " + (error instanceof Error ? error.message : String(error)) });
    socket.end();
    return;
  }
  if (tokenFd !== undefined) { try { closeSync(tokenFd); } catch {} }
  try { unlinkSync(tokenPath); } catch {}
  if (!child.pid) {
    try { unlinkSync(profilePath); } catch {}
    try { unlinkSync(gitProfilePath); } catch {}
    try { unlinkSync(transportProfilePath); } catch {}
    writeFrame(socket, { type: "error", message: "session executor did not start" });
    socket.end();
    return;
  }
  let ownedWorktrees = worktreesBySessionId.get(sessionId);
  if (!ownedWorktrees) {
    ownedWorktrees = new Set();
    worktreesBySessionId.set(sessionId, ownedWorktrees);
  }
  const sessionRecord = {
    id: sessionId,
    capability: sessionCapability,
    generation,
    executorPid: child.pid,
    executorStartedAt: Date.now(),
    profilePath,
    gitProfilePath,
    transportProfilePath: existsSync(transportProfilePath) ? transportProfilePath : null,
    transportSshAuthSocket: process.env.SSH_AUTH_SOCK || null,
    transportSshAuthSocketRealPath,
    transportHome: process.env.HOME || null,
    transportKnownHostsPath,
    transportKnownHostsRealPath,
    gitBinaryPaths,
    gitExecutablePath,
    tempDir,
    gitSocketPath,
    gitToken,
    gitIdentity: await readSafeGlobalGitIdentity(),
    gitServer: null,
    roots: [...context.projectRoots],
    workspace: context.workspace,
    worktrees: ownedWorktrees,
  };
  const gitServer = createServer((gitSocket) => handle(gitSocket, sessionRecord));
  sessionRecord.gitServer = gitServer;
  sessionsByCapability.set(sessionCapability, sessionRecord);
  sessionsById.set(sessionId, sessionCapability);
  // The launcher supervises the executor exactly like a task child: the runtime
  // keeps this connection open as the executor's lease, and closing it (release,
  // worker death via the monitor, launcher signal shutdown) terminates the
  // executor process group - which owns every shell process of that session.
  const launchChild = child;
  let executorReady = false;
  let gitServerReady = false;
  let announced = false;
  let startupStderr = "";
  const announceReady = () => {
    if (announced || !executorReady || !gitServerReady) return;
    announced = true;
    // The gitToken is deliberately NOT part of this frame: the runtime registry
    // has no use for it (it authenticates the executor with `token` only), and
    // the bearer belongs in exactly two places - the launcher's session record
    // (the broker's comparison point) and the executor's environment (the shim's
    // source). Every extra holder is extra copy that can leak.
    writeFrame(socket, { type: "executor-launched", sessionId, execSocket, token: execToken, sessionCapability, profilePath, tempDir, gitSocketPath });
  };
  gitServer.once("error", (error) => {
    if (!announced) {
      writeFrame(socket, { type: "error", message: "session Git broker socket failed: " + error.message });
      socket.end();
      terminate(launchChild);
    }
  });
  gitServer.listen(gitSocketPath, () => {
    try { chmodSync(gitSocketPath, 0o600); } catch {}
    gitServerReady = true;
    announceReady();
  });
  launchChild.stdout?.on("data", (chunk) => {
    const text = String(chunk);
    if (!executorReady && text.includes("pi-desk session executor ready")) {
      executorReady = true;
      announceReady();
    }
    process.stdout.write("[session-executor " + sessionId + "] " + text);
  });
  launchChild.stderr?.on("data", (chunk) => {
    const text = String(chunk);
    if (!executorReady) startupStderr = (startupStderr + text).slice(-8192);
    process.stderr.write("[session-executor " + sessionId + "] " + text);
  });
  launchChild.once("error", (error) => {
    if (!executorReady) writeFrame(socket, { type: "error", message: "session executor: " + error.message });
  });
  launchChild.once("exit", (code, signal) => {
    if (!executorReady) {
      const detail = startupStderr.trim();
      writeFrame(socket, {
        type: "error",
        message: "session executor exited before becoming ready ("
          + (signal ? "signal " + signal : "exit " + String(code)) + ")"
          + (detail ? ": " + detail : ""),
      });
    }
  });
  // Hand the executor to the connection's own child lifecycle: lease close,
  // the worker-death monitor, and exit finalization all apply to it.
  connection.adopt(launchChild);
  trackChild(launchChild, { role: "executor", sessionId });
  const retireRecord = () => {
    ownedGitSocketPaths.delete(gitSocketPath);
    sessionsByCapability.delete(sessionCapability);
    if (sessionsById.get(sessionId) === sessionCapability) sessionsById.delete(sessionId);
    try { gitServer.close(); } catch {}
    try { unlinkSync(gitSocketPath); } catch {}
  };
  connection.onExit(() => {
    retireRecord();
    try { unlinkSync(profilePath); } catch {}
    try { unlinkSync(gitProfilePath); } catch {}
    // Keep the transport profile until the runtime's host-owned profile
    // directory is removed; an in-flight SSH child may still be loading it.
    if (existsSync(execSocket)) { try { unlinkSync(execSocket); } catch {} }
  });
  socket.once('close', () => {
    retireRecord();
    try { unlinkSync(profilePath); } catch {}
    try { unlinkSync(gitProfilePath); } catch {}
    // The host runtime removes the containing profile directory on shutdown.
    // Keeping this file avoids racing an in-flight sandbox-exec profile load.
    if (existsSync(execSocket)) { try { unlinkSync(execSocket); } catch {} }
  });
}
function execFileAsync(file,args,options={}){return new Promise((resolve,reject)=>execFile(file,args,options,(error,stdout,stderr)=>{if(error){if(typeof error.code==="number")error.status=error.code;error.stdout=stdout;error.stderr=stderr;reject(error)}else resolve({stdout:String(stdout??""),stderr:String(stderr??"")})}))}
const HOST_GIT_ENV=Object.freeze({PATH:"/usr/bin:/bin:/usr/sbin:/sbin",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_SYSTEM:"/dev/null",GIT_TERMINAL_PROMPT:"0",GIT_OPTIONAL_LOCKS:"0"});
async function resolveGitExecPath(git="/usr/bin/git"){try{return realpathSync((await execFileAsync(git,["--exec-path"],{encoding:"utf8",stdio:"pipe",timeout:5000,maxBuffer:65536,env:HOST_GIT_ENV})).stdout.trim())}catch{return null}}
async function resolveGitBinaryPaths(git){const paths=new Set(["/usr/bin/git",canonicalPath("/usr/bin/git"),git,canonicalPath(git)]),dir=await resolveGitExecPath(git);if(dir)for(const n of ["git-remote-http","git-remote-https","git-remote-ext","git-remote-ftp","git-remote-ssh","git-upload-pack","git-receive-pack","git-send-pack","git-index-pack","git-pack-objects","git-unpack-objects","git-fast-import","git-fast-export"]){const p=path.join(dir,n);if(existsSync(p)){paths.add(p);try{paths.add(realpathSync(p))}catch{}}}return[...paths]}
async function resolveGitExecutablePath(){try{const{stdout}=await execFileAsync("/usr/bin/xcrun",["--find","git"],{encoding:"utf8",stdio:"pipe",timeout:5000,maxBuffer:65536,env:{PATH:HOST_GIT_ENV.PATH,...(process.env.DEVELOPER_DIR?{DEVELOPER_DIR:process.env.DEVELOPER_DIR}:{})}});const p=stdout.trim();if(p&&path.isAbsolute(p)&&existsSync(p))return realpathSync(p)}catch{}return canonicalPath("/usr/bin/git")}
async function resolveGitBrokerBinaryPaths(git){const paths=new Set([git,canonicalPath(git)]),dir=await resolveGitExecPath(git);if(dir)for(const n of["git-remote-http","git-remote-https"]){const p=path.join(dir,n);if(existsSync(p)){paths.add(p);try{paths.add(realpathSync(p))}catch{}}}return[...paths]}
async function resolveSessionGitCommonDir(workspace,git="/usr/bin/git"){const run=args=>execFileAsync(git,args,{cwd:workspace,encoding:"utf8",stdio:"pipe",timeout:5000,maxBuffer:1048576,env:HOST_GIT_ENV});let top;try{top=realpathSync((await run(["-C",workspace,"rev-parse","--show-toplevel"])).stdout.trim())}catch(e){if(e?.status===128)return null;throw e}if(top!==workspace)throw Error("session Git workspace must be the repository worktree root");const common=realpathSync((await run(["-C",workspace,"rev-parse","--path-format=absolute","--git-common-dir"])).stdout.trim()),listing=(await run(["-C",workspace,"worktree","list","--porcelain"])).stdout;if(![...listing.matchAll(/^worktree (.+)$/gm)].some(m=>{try{return realpathSync(m[1].trim())===workspace}catch{return false}}))throw Error("session workspace is not a registered Git worktree");return common}
async function readSafeGlobalGitIdentity(){const read=async key=>{try{return(await execFileAsync("/usr/bin/git",["config","--global","--no-includes","--get",key],{encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:3000,maxBuffer:65536,env:{HOME:process.env.HOME||"",XDG_CONFIG_HOME:process.env.XDG_CONFIG_HOME||"",PATH:HOST_GIT_ENV.PATH,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_SYSTEM:"/dev/null"}})).stdout.trim()||null}catch{return null}};const[name,email]=await Promise.all([read("user.name"),read("user.email")]);return{name,email}}
async function assertSafeGitConfiguration(cwd,git="/usr/bin/git"){let names="";try{names=(await execFileAsync(git,["-C",cwd,"config","--local","--no-includes","--name-only","--list"],{encoding:"utf8",stdio:"pipe",timeout:5000,maxBuffer:1048576,env:HOST_GIT_ENV})).stdout}catch(e){if(e?.status===128)return new Set();throw Error("cannot inspect repository Git configuration: "+(e instanceof Error?e.message:String(e)))}const unsafe=/^(?:alias\.|filter\.|include\.|includeif\.|core\.(?:hookspath|sshcommand|fsmonitor|attributesfile|pager|editor|askpass|worktree)|extensions\.worktreeconfig|diff\..*\.(?:command|external|textconv)|difftool\..*\.cmd|merge\..*\.driver|merge\.default|pull\.(?:twohead|octopus)|mergetool\..*\.cmd|credential\.helper|protocol\.ext\.allow|remote\..*\.vcs|submodule\..*\.update|gpg\.(?:program|format))$/i;const keys=names.split(/\r?\n/).map(v=>v.trim()).filter(Boolean),bad=keys.find(k=>unsafe.test(k));if(bad)throw Error("pi-desk Git policy: repository config contains a blocked executable setting: "+bad);return new Set(keys.map(k=>k.toLowerCase()))}

async function launchSessionGitCommand(socket, message, connection, session) {
  const policy = validateGitCommand(message.args);
  if (!policy.ok) {
    writeFrame(socket, { type: "error", message: policy.error });
    socket.end();
    return;
  }
  let cwd;
  try { cwd = realpathSync(message.cwd); } catch {
    writeFrame(socket, { type: "error", message: "Git working directory does not exist" });
    socket.end();
    return;
  }
  if (!insideRoot(session.workspace, cwd)) {
    writeFrame(socket, { type: "error", message: "Git working directory is outside this session's workspace" });
    socket.end();
    return;
  }
  let localConfigKeys;
  try {
    localConfigKeys = await assertSafeGitConfiguration(cwd, session.gitExecutablePath || "/usr/bin/git");
  } catch (error) {
    writeFrame(socket, { type: "error", message: error instanceof Error ? error.message : String(error) });
    socket.end();
    return;
  }
  const gitExecutablePath = session.gitExecutablePath || "/usr/bin/git";
  const env = {
    // The host pre-push hook invokes Git itself (merge-base). Resolve that
    // nested invocation to the same real binary that the broker profile
    // explicitly authorizes; /usr/bin/git is an xcrun dispatch stub on macOS.
    PATH: path.dirname(gitExecutablePath) + ":/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: session.tempDir,
    TMPDIR: session.tempDir,
    TMP: session.tempDir,
    TEMP: session.tempDir,
    LANG: process.env.LANG || "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: canonicalGitHookDir,
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "commit.gpgsign",
    GIT_CONFIG_VALUE_2: "false",
    GIT_CONFIG_KEY_3: "protocol.ext.allow",
    GIT_CONFIG_VALUE_3: "never",
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
    GIT_MERGE_AUTOEDIT: "no",
    GIT_SSH_COMMAND: "'" + process.execPath.replace(/'/g, "'\\''") + "' '" + gitTransportScriptPath.replace(/'/g, "'\\''") + "'",
    GIT_SSH_VARIANT: "ssh",
    PI_DESK_GIT_TRANSPORT_SOCKET: socketPath,
    // The transport shim runs only as a child of this session's host-side Git
    // command. Bind its launcher request to the same registered session rather
    // than the runtime's startup-time project-root ceiling.
    PI_DESK_GIT_TRANSPORT_SESSION_CAPABILITY: session.capability,
  };
  if (!localConfigKeys.has("user.name") && session.gitIdentity?.name) {
    env.GIT_AUTHOR_NAME = session.gitIdentity.name;
    env.GIT_COMMITTER_NAME = session.gitIdentity.name;
  }
  if (!localConfigKeys.has("user.email") && session.gitIdentity?.email) {
    env.GIT_AUTHOR_EMAIL = session.gitIdentity.email;
    env.GIT_COMMITTER_EMAIL = session.gitIdentity.email;
  }
  env.TMPDIR = session.tempDir;
  env.TMP = session.tempDir;
  env.TEMP = session.tempDir;
  // A plain non-fast-forward push is invisible to the pre-push hook: Git hands
  // that hook an empty stdin for exactly this update, so the broker judges the
  // refs argv names here. The shape this cannot resolve still runs, hook and
  // remote checks included.
  // The preflight ls-remote reaches an ssh remote through the own transport
  // broker of this launcher (GIT_SSH_COMMAND below): its shim connects back
  // to socketPath and is served by the event loop of this process. A
  // synchronous execFileSync here freezes that loop, the transport request
  // is never answered, Git never exits, and every socket this launcher
  // hosts - the RPC listener and every session broker socket - goes silent
  // behind a kernel-side accept: the client connects, writes, and reads
  // zero bytes while the process stays alive. Measured live as hung
  // ls-remote children and zero-byte RPC replies. Host Git calls in a
  // broker handler must be async: the loop has to stay free to serve the
  // transport the host Git command depends on.
  const blockedPush = await pushPreflightBlockMessage(message.args, {
    runGit: (argv) => new Promise((resolve, reject) => {
      execFile(gitExecutablePath, argv, {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 20_000,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout) => {
        if (!error) {
          resolve(typeof stdout === "string" ? stdout : String(stdout ?? ""));
          return;
        }
        // The preflight reads the exit status off error.status (the
        // spawnSync shape); execFile reports it as error.code.
        reject(Object.assign(new Error(String(error.message || error)), {
          status: typeof error.code === "number" ? error.code : null,
        }));
      });
    }),
  });
  if (blockedPush) {
    // Answer as a declined hook would: the policy sentence on stderr, a non-zero
    // exit, and nothing sent to the remote.
    writeFrame(socket, { type: "stderr", data: Buffer.from(blockedPush + "\n", "utf8").toString("base64") });
    writeFrame(socket, { type: "exit", code: 1, signal: null });
    socket.end();
    return;
  }
  const child = spawn("/usr/bin/sandbox-exec", [
    "-f", session.gitProfilePath || session.profilePath,
    gitExecutablePath,
    // Keep the hook directory host-selected and above repository-local config.
    "-c", "core.hooksPath=" + canonicalGitHookDir,
    ...message.args,
  ], {
    cwd,
    env,
    detached: true,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  connection.adopt(child);
  connection.onExit(() => untrackChild(child));
  trackChild(child, { role: "git-command", sessionId: session.id });
  forwardOutput(child.stdout, socket, "stdout", () => connection.onOutput());
  forwardOutput(child.stderr, socket, "stderr", () => connection.onOutput());
  child.once("error", (error) => {
    writeFrame(socket, { type: "error", message: "cannot start Git: " + error.message });
    socket.end();
  });
}

/**
 * Host-mediated process inspection for the OS-gated binaries (/bin/ps,
 * /usr/bin/top). macOS refuses execve of entitlement-gated binaries from any
 * sandboxed process (measured: EPERM at execve under every Seatbelt container,
 * including a bare (allow default) one - this is AMFI platform policy, not a
 * Pi Desk rule), so the session's PATH shims route the request here and the
 * launcher runs the fixed binary unsandboxed, under the session's bearer, with
 * the strict read-only argument grammar. The binary table and grammar are the
 * whole surface: no shell, no name from the wire, output byte-capped, bounded
 * timeout, process-group termination on kill/disconnect.
 */
function launchInspectCommand(socket, message, connection, session) {
  const validated = validateInspectRequest(message.name, message.args);
  if (!validated.ok) {
    writeFrame(socket, { type: "error", message: "inspect refused: " + validated.reason });
    socket.end();
    return;
  }
  const env = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: process.env.LANG || "C",
    TERM: "dumb",
  };
  let bytes = 0;
  let overCap = false;
  let done = false;
  const child = spawn(validated.bin, validated.argv, {
    cwd: session.workspace,
    env,
    detached: true,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  connection.adopt(child);
  connection.onExit(() => { active.delete(child); clearTimeout(timeoutHandle); });
  active.add(child);
  const timeoutHandle = setTimeout(() => {
    if (done) return;
    writeFrame(socket, { type: "error", message: "inspect command timed out" });
    terminate(child, "SIGKILL");
  }, INSPECT_TIMEOUT_MS);
  timeoutHandle.unref?.();
  const forward = (stream, type) => {
    stream?.on("data", (chunk) => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > INSPECT_MAX_OUTPUT_BYTES) {
        overCap = true;
        writeFrame(socket, { type: "error", message: "inspect output exceeded the limit" });
        terminate(child, "SIGKILL");
        return;
      }
      connection.onOutput();
      writeFrame(socket, { type, data: chunk.toString("base64") });
    });
  };
  forward(child.stdout, "stdout");
  forward(child.stderr, "stderr");
  child.once("error", (error) => {
    if (done) return;
    done = true;
    clearTimeout(timeoutHandle);
    writeFrame(socket, { type: "error", message: "cannot start inspect command: " + error.message });
    socket.end();
  });
  // The exit frame is answered by the connection's finalizeChild (the adopted
  // child's single exit writer), exactly like the Git broker path.
}

async function launchSessionWorktreeOperation(socket,message,connection){
 const session=sessionsByCapability.get(typeof message.sessionCapability==="string"?message.sessionCapability:"");
 if(!session||sessionsById.get(session.id)!==session.capability||sessionsByCapability.get(session.capability)!==session){writeFrame(socket,{type:"error",message:"unauthorized session worktree capability"});socket.end();return}
 const git=session.gitExecutablePath;if(typeof git!=="string"||!path.isAbsolute(git)){writeFrame(socket,{type:"error",message:"session Git executable is not trusted"});socket.end();return}
 let repoRoot,baseDir;
 try{const workspace=realpathSync(session.workspace);if(workspace!==session.workspace)throw Error("session workspace changed after registration");const common=await resolveSessionGitCommonDir(workspace,git);if(!common)throw Error("session workspace is not a Git repository");const parent=path.dirname(common);repoRoot=path.basename(common)===".git"?parent:common;try{const txt=readFileSync(path.join(parent,".git"),"utf8"),m=/^gitdir:\s*(.+?)\s*$/m.exec(txt);if(m&&realpathSync(path.resolve(parent,m[1]))===common)repoRoot=parent}catch{}repoRoot=realpathSync(repoRoot);const suffix=process.env.PI_WEB_WORKTREE_BASE_SUFFIX?.trim()||"-worktrees";if(!suffix||path.basename(suffix)!==suffix||suffix.includes(".."))throw Error("invalid managed worktree base suffix");baseDir=path.resolve(repoRoot+suffix);await assertSafeGitConfiguration(repoRoot,git)}catch(e){writeFrame(socket,{type:"error",message:"cannot resolve session repository: "+(e instanceof Error?e.message:String(e))});socket.end();return}
 let args,result,realTarget;
 if(message.type==="worktree-create"){const branch=message.branch;if(typeof branch!=="string"||!/^pi-web-agent-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(branch)){writeFrame(socket,{type:"error",message:"invalid generated subagent worktree branch"});socket.end();return}const target=path.join(baseDir,branch);try{try{const st=lstatSync(baseDir);if(st.isSymbolicLink()||!st.isDirectory()||(typeof process.getuid==="function"&&st.uid!==process.getuid())||(st.mode&0o077)!==0)throw Error("managed worktree base ownership or permissions are invalid")}catch(e){if(e?.code!=="ENOENT")throw e;mkdirSync(baseDir,{recursive:true,mode:0o700});const st=lstatSync(baseDir);if(st.isSymbolicLink()||!st.isDirectory()||(typeof process.getuid==="function"&&st.uid!==process.getuid())||(st.mode&0o077)!==0)throw Error("managed worktree base ownership or permissions are invalid")}try{lstatSync(target);throw Error("worktree destination already exists")}catch(e){if(e?.code!=="ENOENT")throw e}try{await execFileAsync(git,["-C",repoRoot,"show-ref","--verify","--quiet","refs/heads/"+branch],{cwd:repoRoot,stdio:"ignore",timeout:5000,env:HOST_GIT_ENV});throw Error("subagent worktree branch already exists")}catch(e){if(e?.message==="subagent worktree branch already exists"||e?.status!==1)throw e}}catch(e){writeFrame(socket,{type:"error",message:e instanceof Error?e.message:String(e)});socket.end();return}args=["-C",repoRoot,"worktree","add","-b",branch,"--",target];result=()=>({path:realpathSync(target),branch})}
 else if(message.type==="worktree-remove"){if(typeof message.path!=="string"||!path.isAbsolute(message.path)){writeFrame(socket,{type:"error",message:"worktree removal requires an absolute path"});socket.end();return}const target=path.resolve(message.path),rel=path.relative(baseDir,target);if(!rel||rel.startsWith("..")||path.isAbsolute(rel)||path.dirname(rel)!=="."||!/^pi-web-agent-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(path.basename(target))){writeFrame(socket,{type:"error",message:"refusing path outside managed subagent worktrees"});socket.end();return}let registered=false;try{const st=lstatSync(target);if(st.isSymbolicLink()||!st.isDirectory()||(typeof process.getuid==="function"&&st.uid!==process.getuid()))throw Error("worktree target is not an owned real directory");const rb=realpathSync(baseDir);if(rb!==baseDir)throw Error("managed worktree base changed after validation");realTarget=realpathSync(target);const rr=path.relative(rb,realTarget);if(!rr||rr.startsWith("..")||path.isAbsolute(rr)||path.dirname(rr)!=="."||!session.worktrees.has(realTarget))throw Error("worktree is not owned by this session capability");const listing=(await execFileAsync(git,["-C",repoRoot,"worktree","list","--porcelain"],{cwd:repoRoot,encoding:"utf8",stdio:"pipe",timeout:5000,maxBuffer:1048576,env:HOST_GIT_ENV})).stdout;registered=[...listing.matchAll(/^worktree (.+)$/gm)].some(m=>{try{return realpathSync(m[1].trim())===realTarget}catch{return false}})}catch(e){writeFrame(socket,{type:"error",message:e instanceof Error?e.message:String(e)});socket.end();return}if(!registered){writeFrame(socket,{type:"error",message:"target is not a registered subagent worktree"});socket.end();return}args=["-C",repoRoot,"worktree","remove","--",target];result=()=>({removed:true,path:target})}
 else{writeFrame(socket,{type:"error",message:"unsupported worktree operation"});socket.end();return}
 const env={PATH:path.dirname(git)+":/usr/bin:/bin:/usr/sbin:/sbin",HOME:session.tempDir,TMPDIR:session.tempDir,TMP:session.tempDir,TEMP:session.tempDir,LANG:"C",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_SYSTEM:"/dev/null",GIT_TERMINAL_PROMPT:"0",GIT_OPTIONAL_LOCKS:"0",GIT_PAGER:"cat",PAGER:"cat",GIT_CONFIG_COUNT:"3",GIT_CONFIG_KEY_0:"core.hooksPath",GIT_CONFIG_VALUE_0:"/dev/null",GIT_CONFIG_KEY_1:"core.fsmonitor",GIT_CONFIG_VALUE_1:"false",GIT_CONFIG_KEY_2:"protocol.ext.allow",GIT_CONFIG_VALUE_2:"never"};
 const child=spawn(git,args,{cwd:repoRoot,env,detached:true,shell:false,windowsHide:true,stdio:["ignore","ignore","pipe"]});let stderr="";child.stderr?.on("data",c=>{stderr=(stderr+String(c)).slice(-16384)});connection.adopt(child);trackChild(child,{role:"git-worktree",sessionId:session.id});connection.onExit((code,signal)=>{untrackChild(child);if(code===0){try{const value=result();if(message.type==="worktree-create")session.worktrees.add(realpathSync(value.path));else if(realTarget)session.worktrees.delete(realTarget);writeFrame(socket,{type:"worktree-result",result:value})}catch(e){writeFrame(socket,{type:"error",message:"worktree verification failed: "+(e instanceof Error?e.message:String(e))})}}else writeFrame(socket,{type:"error",message:stderr.trim()||("Git worktree operation failed"+(signal?" ("+signal+")":""))})});child.once("error",e=>writeFrame(socket,{type:"error",message:"cannot start Git worktree operation: "+e.message}))
}
function cleanSessionTemp(socket, message) {
  if (typeof message.dir !== "string") {
    writeFrame(socket, { type: "error", message: "temp cleanup requires a directory" });
    socket.end();
    return;
  }
  try {
    cleanupSessionTempDir(message.dir);
    writeFrame(socket, { type: "cleaned" });
  } catch (error) {
    writeFrame(socket, { type: "error", message: "temp cleanup refused: " + (error instanceof Error ? error.message : String(error)) });
  }
  socket.end();
}
try { if (existsSync(socketPath)) unlinkSync(socketPath); } catch {}
const active = new Set();
// Role attribution for every child this launcher started, keyed by the
// ChildProcess object: the Resource dashboard's process tree says *what* each
// child is (an executor, a session task, a brokered Git command, an SSH
// transport, a worktree operation) and which session owns it. Bookkeeping only:
// it gates no launch, terminates nothing, and dies with the process.
const childInfo = new Map();
function trackChild(child, info) {
  active.add(child);
  childInfo.set(child, { ...info, startedAt: Date.now() });
}
function untrackChild(child) {
  active.delete(child);
  childInfo.delete(child);
}
const lingeringGroups = new Set();
function cleanupFiles() {
  try { unlinkSync(socketPath); } catch {}
  for (const gitSocketPath of ownedGitSocketPaths) {
    try { unlinkSync(gitSocketPath); } catch {}
  }
  ownedGitSocketPaths.clear();
  try { rmSync(canonicalChildProfileDir, { recursive: true, force: true }); } catch {}
  try { rmSync(canonicalGitHookDir, { recursive: true, force: true }); } catch {}
  // Stale private temp dirs: release cleans each one; a crash can leave one
  // behind. Sweep the shared root only when it is empty (rmdir refuses a
  // non-empty directory), so a resumed session's directory and any crash
  // leftover belonging to a live session are never touched.
  try { rmSync(SESSION_TEMP_ROOT, { recursive: false }); } catch {}
}
process.once("exit", () => {
  for (const child of active) if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
  for (const pid of lingeringGroups) { try { process.kill(-pid, "SIGKILL"); } catch {} }
  cleanupFiles();
});
const MAX_FRAME = 2 * 1024 * 1024;
const SAFE_ENV = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "TMPDIR", "TMP", "TEMP",
  "LANG", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI", "NODE_ENV",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "npm_config_cache", "NPM_CONFIG_CACHE",
  "PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL",
  "PI_RUNTIME_CWD", "PI_RUNTIME_PROJECT_ROOT",
]);
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
function configuredEnvironment(input) {
  if (input === undefined) return Object.create(null);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("invalid configured child environment");
  }
  const entries = Object.entries(input);
  if (entries.length > 256) throw new Error("configured child environment has too many entries");
  const output = Object.create(null);
  let totalBytes = 0;
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(key) || typeof value !== "string" || value.includes("\0") || value.length > 16_384) {
      throw new Error("invalid configured child environment entry");
    }
    const upper = key.toUpperCase();
    const protectedName = upper === "HOME" || upper === "USER" || upper === "LOGNAME"
      || upper === "TMPDIR" || upper === "TMP" || upper === "TEMP" || upper === "PWD"
      || upper === "PI_CODING_AGENT_DIR" || upper.startsWith("PI_AGENT_")
      || upper === "PI_WEB_PASSWORD" || upper === "PI_WEB_GATEWAY_OWNED" || upper === "NPM_CONFIG_CACHE"
      || upper.startsWith("PI_DESK_") || upper.startsWith("PI_RUNTIME_") || upper.startsWith("PI_SESSION_")
      || upper.startsWith("XDG_") || upper.startsWith("GIT_CONFIG_")
      || upper === "GIT_SSH" || upper === "GIT_SSH_COMMAND" || upper === "GIT_SSH_VARIANT"
      || upper === "GIT_TERMINAL_PROMPT" || upper === "GIT_ASKPASS" || upper === "SSH_AUTH_SOCK"
      || upper === "SSH_AGENT_PID" || upper === "SSH_ASKPASS" || upper === "SSH_ASKPASS_REQUIRE"
      || upper === "GPG_AGENT_INFO";
    if (protectedName) throw new Error("configured child environment cannot override host-managed variable " + key);
    totalBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    if (totalBytes > 262_144) throw new Error("configured child environment exceeds the size limit");
    output[key] = value;
  }
  return output;
}
function safeEnvironment(input, cwd, configuredInput) {
  const output = Object.create(null);
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (SAFE_ENV.has(key) && typeof value === "string" && value.length <= 16_384 && !key.includes("TOKEN")) {
        output[key] = value;
      }
    }
  }
  Object.assign(output, configuredEnvironment(configuredInput));
  // These values are host-selected and cannot be overridden by a request.
  const scratch = path.dirname(socketPath);
  const childHome = path.join(scratch, "home");
  const childTmp = path.join(scratch, "tmp");
  mkdirSync(childHome, { recursive: true, mode: 0o700 });
  mkdirSync(childTmp, { recursive: true, mode: 0o700 });
  output.PATH = output.PATH || "/usr/bin:/bin:/usr/sbin:/sbin";
  output.HOME = childHome;
  output.TMPDIR = childTmp;
  output.TMP = childTmp;
  output.TEMP = childTmp;
  output.XDG_CACHE_HOME = path.join(childHome, ".cache");
  output.XDG_CONFIG_HOME = path.join(childHome, ".config");
  output.XDG_DATA_HOME = path.join(childHome, ".local", "share");
  output.PWD = cwd;
  output.PI_RUNTIME_CWD = cwd;
  output.PI_DESK_SANDBOX_SCRATCH = scratch;
  output.PI_DESK_SESSION_SANDBOX_ACTIVE = "1";
  delete output.PI_DESK_CHILD_LAUNCH_SOCKET;
  delete output.PI_DESK_CHILD_LAUNCH_TOKEN;
  delete output.PI_DESK_SANDBOX_AGENT_DIR;
  delete output.PI_CODING_AGENT_DIR;
  return output;
}
function writeFrame(socket, value) {
  if (socket.destroyed) return false;
  return socket.write(JSON.stringify(value) + "\n");
}
function forwardOutput(stream, socket, type, onChunk = () => {}) {
  stream.on("data", (data) => {
    onChunk();
    if (!writeFrame(socket, { type, data: Buffer.from(data).toString("base64") })) {
      stream.pause();
      socket.once("drain", () => {
        stream.resume();
        onChunk();
      });
    }
  });
}
function processGroupAlive(pid) {
  try { process.kill(-pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}
function terminateGroup(pid, signal = "SIGTERM") {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch {}
  if (signal !== "SIGKILL") {
    const timer = setTimeout(() => terminateGroup(pid, "SIGKILL"), 1500);
    timer.unref?.();
  }
}
function terminate(child, signal = "SIGTERM") {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); } catch {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(signal); } catch {}
    }
  }
  if (signal !== "SIGKILL") {
    const timer = setTimeout(() => terminateGroup(child.pid, "SIGKILL"), 500);
    timer.unref?.();
  }
}
function authorizeToken(candidate) {
  if (typeof candidate !== "string") return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}
// ---------------------------------------------------------------------------
// Read-only status for the Resource dashboard's process tree.
//
// One frame, bounded: the launcher's own counters (a self-measured CPU delta on
// its own clock - the only honest CPU figure for a process from inside it; the
// first answer is null, never a made-up number), the executor processes it
// launched (pid, generation, start time), the task/Git children it tracks, and
// `ps` counters for **exactly the pids it names** - a bounded `ps -p` list, not
// a full process-table scan. Nothing here answers a token, a socket path, a
// profile path, a temp dir, a command line, or any work content.
// ---------------------------------------------------------------------------
let launcherLastCpu = null;
function launcherCpuPercent() {
  const now = Date.now();
  const usage = process.cpuUsage();
  const previous = launcherLastCpu;
  launcherLastCpu = { at: now, user: usage.user, system: usage.system };
  if (!previous || now <= previous.at) return null;
  const cpuMicros = (usage.user - previous.user) + (usage.system - previous.system);
  if (cpuMicros < 0) return null;
  return Math.round((cpuMicros / ((now - previous.at) * 10)) * 10) / 10;
}

function readProcessStats(pids) {
  const unique = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && pid > 0).slice(0, 256);
  if (unique.length === 0) return Promise.resolve(new Map());
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-o", "pid=,ppid=,pcpu=,rss=,comm=", "-p", unique.join(",")], {
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 1 << 20,
    }, (error, stdout) => {
      // A missing `ps` (or a refused pid) answers an empty map: every consumer
      // renders those rows' counters as unavailable, never as zero.
      const out = new Map();
      if (error) return resolve(out);
      for (const line of String(stdout).split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        out.set(pid, {
          pid,
          ppid: Number(match[2]),
          cpuPct: Number(match[3]),
          rssBytes: Number(match[4]) * 1024,
          comm: String(match[5] ?? "").trim().slice(0, 200),
        });
      }
      resolve(out);
    });
  });
}

async function launcherStatus(socket) {
  const executors = [];
  for (const [sessionId, capability] of sessionsById) {
    const record = sessionsByCapability.get(capability);
    if (!record) continue;
    executors.push({
      sessionId,
      pid: record.executorPid ?? null,
      generation: record.generation ?? null,
      startedAt: record.executorStartedAt ?? null,
    });
  }
  const taskChildren = [];
  for (const child of active) {
    const info = childInfo.get(child);
    if (!info || !child.pid) continue;
    // The executor row reports the executor process; never list it twice.
    if (info.role === "executor") continue;
    taskChildren.push({ pid: child.pid, role: info.role, sessionId: info.sessionId ?? null, startedAt: info.startedAt ?? null });
  }
  const stats = await readProcessStats([
    process.pid, workerPid,
    ...executors.map((entry) => entry.pid),
    ...taskChildren.map((entry) => entry.pid),
  ]);
  const memory = process.memoryUsage();
  writeFrame(socket, {
    type: "launcher-status",
    pid: process.pid,
    ppid: process.ppid,
    workerPid,
    workerAlive: workerAlive(),
    uptimeMs: Math.round(process.uptime() * 1000),
    cpuPct: launcherCpuPercent(),
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    executors: executors.map((entry) => ({ ...entry, ...(stats.get(entry.pid) ?? {}) })),
    taskChildren: taskChildren.map((entry) => ({ ...entry, ...(stats.get(entry.pid) ?? {}) })),
  });
  socket.end();
}
function handle(socket, gitSession = null) {
  socket.setEncoding("utf8");
  let buffer = "";
  let child = null;
  let started = false;
  let gitCommandStarted = false;
  let inspectStarted = false;
  let normalCompletion = false;
  let childExited = false;
  let childExitCode = null;
  let childExitSignal = null;
  let exitIdleTimer = null;
  const cleanup = () => {
    if (child && !normalCompletion) terminate(child);
  };
  const exitCallbacks = [];
  const connection = {
    onOutput() { onChildOutput(); },
    adopt(c) {
      child = c;
      c.once("exit", (code, signal) => {
        childExited = true;
        childExitCode = code;
        childExitSignal = signal;
        for (const callback of exitCallbacks) {
          try { callback(code, signal); } catch {}
        }
        armExitIdleTimer();
      });
    },
    onExit(callback) { exitCallbacks.push(callback); },
  };
  socket.once("close", cleanup);
  socket.on("error", cleanup);
  const finalizeChild = () => {
    if (normalCompletion || !child) return;
    normalCompletion = true;
    if (exitIdleTimer) clearTimeout(exitIdleTimer);
    untrackChild(child);
    if (child.pid && processGroupAlive(child.pid)) {
      lingeringGroups.add(child.pid);
      terminateGroup(child.pid, "SIGTERM");
    }
    writeFrame(socket, { type: "exit", code: childExitCode, signal: childExitSignal });
    socket.end();
  };
  const armExitIdleTimer = () => {
    if (exitIdleTimer) clearTimeout(exitIdleTimer);
    exitIdleTimer = setTimeout(finalizeChild, 100);
    exitIdleTimer.unref?.();
  };
  const onChildOutput = () => {
    if (childExited) armExitIdleTimer();
  };
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_FRAME) {
      writeFrame(socket, { type: "error", message: "request frame exceeded the limit" });
      socket.destroy();
      return;
    }
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch {
        writeFrame(socket, { type: "error", message: "invalid request frame" });
        socket.destroy();
        return;
      }
      if (started) {
        // One request per connection. A running child's own control frames
        // (stdin, stdin-end, signal) are that request's continuation and must
        // keep reaching it, and a duplicate Git command is answered beside the
        // child below so the first command still reports its own exit. Only a
        // duplicate REQUEST is refused here, and the socket closes with it.
        if (gitSession && message.type === "inspect") {
          writeFrame(socket, { type: "error", message: "only one inspect command is allowed per broker connection" });
          socket.end();
          return;
        }
        if (message.type === "start" || message.type === "executor" || message.type === "git-transport"
          || message.type === "worktree-operation" || message.type === "temp-cleanup") {
          writeFrame(socket, { type: "error", message: "only one request is allowed per launcher connection" });
          socket.end();
          return;
        }
      }
      if (!started) {
        started = true;
        if (message.type === "git-command") {
          if (!gitSession || gitCommandStarted) {
            writeFrame(socket, { type: "error", message: gitSession ? "only one Git command is allowed per broker connection" : "Git commands require the private session broker socket" });
            socket.end();
            return;
          }
          // Ownership, not reachability: only the owning session's executor holds
          // this generation's token. A foreign session that finds the socket path
          // has no way to present it, and its command never reaches Git.
          const refusal = gitBrokerRefusal(message, gitSession);
          if (refusal) {
            writeFrame(socket, { type: "error", message: refusal });
            socket.end();
            return;
          }
          gitCommandStarted = true;
          launchSessionGitCommand(socket, message, connection, gitSession).catch((error) => {
            writeFrame(socket, { type: "error", message: "git command failed: " + (error instanceof Error ? error.message : String(error)) });
            socket.end();
          });
          continue;
        }
        if (message.type === "inspect") {
          // Host-mediated process inspection (ps/top). macOS refuses execve of
          // these entitlement-gated binaries from any sandboxed process (AMFI
          // EPERM), and no Seatbelt rule widens that. The broker runs the
          // FIXED binary on the host under a strict read-only argument
          // grammar, gated by this session's bearer, one command per
          // connection - the same trust shape as the Git broker.
          if (!gitSession) {
            writeFrame(socket, { type: "error", message: "inspect commands require the private session broker socket" });
            socket.end();
            return;
          }
          if (inspectStarted) {
            writeFrame(socket, { type: "error", message: "only one inspect command is allowed per broker connection" });
            socket.end();
            return;
          }
          if (!gitBrokerAuthorized(message?.token, gitSession.gitToken)) {
            writeFrame(socket, { type: "error", message: "unauthorized inspect request" });
            socket.end();
            return;
          }
          inspectStarted = true;
          launchInspectCommand(socket, message, connection, gitSession);
          continue;
        }
        // Git transport is the only token-gate exception: its unguessable session
        // capability authorizes only this narrow SSH relay, not other launcher APIs.
        if (message.type !== "git-transport" && !authorizeToken(message.token)) {
          writeFrame(socket, { type: "error", message: "unauthorized child-launch request" });
          socket.end();
          return;
        }
        if (message.type === "git-transport") {
          let cwd;
          try { cwd = realpathSync(message.cwd); } catch {
            writeFrame(socket, { type: "error", message: "Git working directory does not exist" }); socket.end(); return;
          }
          const transportSession = sessionsByCapability.get(
            typeof message.sessionCapability === "string" ? message.sessionCapability : "",
          );
          if (!transportSession) {
            writeFrame(socket, { type: "error", message: "unauthorized session Git transport capability" });
            socket.end();
            return;
          }
          // SSH is a continuation of the owning session's brokered Git command.
          // Validate against that session's registered workspace, not the
          // launcher's startup-time roots (which belong to the runtime project).
          if (!insideRoot(transportSession.workspace, cwd)) {
            writeFrame(socket, { type: "error", message: "Git transport working directory is outside this session's workspace" });
            socket.end();
            return;
          }
          try {
            if (!process.env.HOME) throw new Error("host HOME is unavailable for SSH host-key verification");
            if (!process.env.SSH_AUTH_SOCK) throw new Error("host SSH agent is unavailable");
            if (!transportSession.transportProfilePath) throw new Error("per-session SSH transport profile is unavailable");
            const currentKnownHostsPath = path.join(process.env.HOME, ".ssh", "known_hosts");
            if (transportSession.transportSshAuthSocket !== process.env.SSH_AUTH_SOCK
              || transportSession.transportSshAuthSocketRealPath !== canonicalPath(process.env.SSH_AUTH_SOCK)
              || transportSession.transportHome !== process.env.HOME
              || transportSession.transportKnownHostsPath !== currentKnownHostsPath
              || transportSession.transportKnownHostsRealPath !== canonicalPath(currentKnownHostsPath)) {
              throw new Error("host SSH agent or known-hosts path changed; restart the runtime to refresh the session profile");
            }
            const sshAgentStat = statSync(process.env.SSH_AUTH_SOCK);
            if (!sshAgentStat.isSocket()
              || (typeof process.getuid === "function" && sshAgentStat.uid !== process.getuid())
              || (sshAgentStat.mode & 0o077) !== 0) {
              throw new Error("host SSH agent socket ownership or permissions are invalid");
            }
            const request = parseGitSshArguments(message.args);
            const sshArgs = buildGitHubSshArguments(request, process.env.HOME);
            const sshEnv = {
              PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin",
              // SSH receives a private per-session HOME. Its only host-home
              // read is the explicit known_hosts file in the Seatbelt profile.
              HOME: transportSession.tempDir,
              TMPDIR: transportSession.tempDir,
              TMP: transportSession.tempDir,
              TEMP: transportSession.tempDir,
              ...(process.env.USER ? { USER: process.env.USER } : {}),
              ...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
              ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
              SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
            };
            child = spawn("/usr/bin/sandbox-exec", [
              "-f", transportSession.transportProfilePath,
              "/usr/bin/ssh", ...sshArgs,
            ], {
              cwd: transportSession.tempDir,
              env: sshEnv,
              detached: true,
              shell: false,
              windowsHide: true,
              stdio: ["pipe", "pipe", "pipe"],
            });
            trackChild(child, { role: "git-transport", sessionId: transportSession.id });
            forwardOutput(child.stdout, socket, "stdout");
            forwardOutput(child.stderr, socket, "stderr");
            child.once("error", (error) => writeFrame(socket, { type: "error", message: error.message }));
            child.once("close", (code, signal) => { untrackChild(child); writeFrame(socket, { type: "exit", code, signal }); socket.end(); });
          } catch (error) {
            writeFrame(socket, { type: "error", message: error instanceof Error ? error.message : String(error) }); socket.end();
          }
          continue;
        }
        if (message.type === "status") {
          // Read-only status for the Resource dashboard's process tree (the token
          // gate above admitted it). One frame, bounded, no secrets - see launcherStatus.
          launcherStatus(socket).catch((error) => {
            writeFrame(socket, { type: "error", message: "launcher status failed: " + (error instanceof Error ? error.message : String(error)) });
            socket.end();
          });
          return;
        }
        if (message.type === "executor") {
          launchSessionExecutor(socket, message, connection).catch(error=>{writeFrame(socket,{type:"error",message:"session executor launch failed: "+(error instanceof Error?error.message:String(error))});socket.end()});
          continue;
        }
        if (message.type === "broker-refresh") {
          // Token-authenticated (the gate above): the sandboxed worker asks the
          // trusted host to re-materialize its broker copies from the real
          // agent-dir files, so a long-lived worker's model catalog,
          // credentials and MCP config follow edits made after its spawn.
          refreshBrokerCopies(socket);
          return;
        }
        if (message.type === "worktree-create" || message.type === "worktree-remove") {
          launchSessionWorktreeOperation(socket,message,connection).catch(error=>{writeFrame(socket,{type:"error",message:"worktree operation failed: "+(error instanceof Error?error.message:String(error))});socket.end()});
          continue;
        }
        if (message.type === "temp-cleanup") {
          cleanSessionTemp(socket, message);
          return;
        }
        if (message.type !== "start") {
          writeFrame(socket, { type: "error", message: "unsupported child-launch request" }); socket.end(); return;
        }
        if (typeof message.command !== "string" || !message.command || message.command.includes("\0")
          || !Array.isArray(message.args) || message.args.length > 4096
          || message.args.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 1_000_000)) {
          writeFrame(socket, { type: "error", message: "invalid command request" });
          socket.end();
          return;
        }
        let cwd;
        try { cwd = realpathSync(message.cwd); } catch {
          writeFrame(socket, { type: "error", message: "working directory does not exist" });
          socket.end();
          return;
        }
        // The launcher is exclusively for session-owned subprocesses. Generic
        // runtime integrations spawn directly from the unsandboxed runtime and
        // must never be assigned a shared runtime-child profile.
        const sessionCapability = typeof message.sessionCapability === "string" ? message.sessionCapability : null;
        const session = sessionCapability ? sessionsByCapability.get(sessionCapability) : null;
        if (!sessionCapability) {
          writeFrame(socket, { type: "error", message: "a registered session execution capability is required; generic runtime children must spawn directly" });
          socket.end();
          return;
        }
        if (!session) {
          writeFrame(socket, { type: "error", message: "unauthorized session execution capability" });
          socket.end();
          return;
        }
        if (message.configuredEnv !== undefined && !session) {
          writeFrame(socket, { type: "error", message: "configured MCP environment requires a registered session execution capability" });
          socket.end();
          return;
        }
        const approvedRoots = session.roots;
        if (!approvedRoots.some((root) => inside(root, cwd))) {
          writeFrame(socket, { type: "error", message: "working directory is outside the approved roots for this request" });
          socket.end();
          return;
        }
        try {
          const childEnv = safeEnvironment(message.env, cwd, message.configuredEnv);
          if (session) {
            // The session profile denies the shared scratch home/tmp; a task of
            // this session gets its private temp dir as HOME and TMPDIR, and
            // its caches live inside it (all writable under the session layer).
            childEnv.HOME = session.tempDir;
            childEnv.TMPDIR = session.tempDir;
            childEnv.TMP = session.tempDir;
            childEnv.TEMP = session.tempDir;
            childEnv.PI_DESK_SANDBOX_SCRATCH = session.tempDir;
            childEnv.npm_config_cache = path.join(session.tempDir, "npm-cache");
            childEnv.NPM_CONFIG_CACHE = childEnv.npm_config_cache;
            childEnv.XDG_CACHE_HOME = path.join(session.tempDir, ".cache");
            childEnv.XDG_CONFIG_HOME = path.join(session.tempDir, ".config");
            childEnv.XDG_DATA_HOME = path.join(session.tempDir, ".local", "share");
            for (const dir of [childEnv.npm_config_cache, childEnv.XDG_CACHE_HOME, childEnv.XDG_CONFIG_HOME, childEnv.XDG_DATA_HOME]) {
              mkdirSync(dir, { recursive: true, mode: 0o700 });
            }
            // The session's PATH brokers ride into its task children too, so
            // every execution path of this session follows the same security
            // policy: `git` uses the host Git broker and the OS-gated
            // inspection binaries (ps, top) use the host inspect broker, both
            // under THIS session's bearer and this session's workspace. The
            // values are host-owned (session record + fixed constants), never
            // taken from the request - safeEnvironment strips TOKEN keys, so
            // they must be re-armed here beside the session they belong to.
            childEnv.PI_DESK_GIT_COMMAND_SOCKET = session.gitSocketPath;
            childEnv.PI_DESK_GIT_COMMAND_TOKEN = session.gitToken;
            childEnv.PI_DESK_GIT_COMMAND_SCRIPT = GIT_COMMAND_SCRIPT;
            childEnv.PI_DESK_GIT_COMMAND_NODE = process.env.PI_DESK_GIT_COMMAND_NODE || process.execPath;
            childEnv.PI_DESK_GIT_COMMAND_SHIM_DIR = BIN_DIR;
            childEnv.PATH = BIN_DIR + ":" + (childEnv.PATH || "/usr/bin:/bin:/usr/sbin:/sbin");
          }
          child = spawn("/usr/bin/sandbox-exec", ["-f", session.profilePath, message.command, ...message.args], {
            cwd,
            env: childEnv,
            detached: true,
            shell: false,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          });
          trackChild(child, { role: "session-task", sessionId: session.id });
          forwardOutput(child.stdout, socket, "stdout", onChildOutput);
          forwardOutput(child.stderr, socket, "stderr", onChildOutput);
          child.stdout.once("end", () => {
            if (childExited && child.stderr.readableEnded) finalizeChild();
          });
          child.stderr.once("end", () => {
            if (childExited && child.stdout.readableEnded) finalizeChild();
          });
          child.once("error", (error) => writeFrame(socket, { type: "error", message: error.message }));
          child.once("exit", (code, signal) => {
            childExited = true;
            childExitCode = code;
            childExitSignal = signal;
            if (child.stdout.readableEnded && child.stderr.readableEnded) finalizeChild();
            else armExitIdleTimer();
          });
          child.once("close", (code, signal) => {
            if (code !== null) childExitCode = code;
            if (signal) childExitSignal = signal;
            finalizeChild();
          });
        } catch (error) {
          writeFrame(socket, { type: "error", message: error instanceof Error ? error.message : String(error) });
          socket.end();
        }
      } else if (gitSession && message.type === "git-command") {
        writeFrame(socket, { type: "error", message: "only one Git command is allowed per broker connection" });
        return;
      } else if (message.type === "stdin" && typeof message.data === "string" && child?.stdin && !child.stdin.destroyed) {
        try { child.stdin.write(Buffer.from(message.data, "base64")); } catch {}
      } else if (message.type === "stdin-end") {
        try { child?.stdin?.end(); } catch {}
      } else if (message.type === "signal" && ["SIGINT", "SIGTERM", "SIGHUP"].includes(message.signal)) {
        terminate(child, message.signal);
      }
    }
  });
}
// Recover socket filesystem entries left by a launcher killed before its exit
// handler ran. The cleanup probes each path and preserves every live listener.
await cleanupStaleSessionGitSockets(SESSION_TEMP_ROOT).catch((error) => {
  process.stderr.write("pi-desk child launcher: stale Git socket cleanup skipped: " + error.message + "\n");
});
const server = createServer(handle);
server.on("error", (error) => {
  process.stderr.write("pi-desk child launcher: " + error.message + "\n");
  process.exitCode = 1;
});
server.listen(socketPath, () => {
  try { chmodSync(socketPath, 0o600); } catch {}
  process.stdout.write("pi-desk child launcher ready\n");
});
function workerAlive() {
  try { process.kill(workerPid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}
const monitor = setInterval(() => {
  if (workerAlive()) {
    for (const pid of lingeringGroups) {
      if (!processGroupAlive(pid)) lingeringGroups.delete(pid);
    }
    return;
  }
  clearInterval(monitor);
  for (const child of active) terminate(child, "SIGKILL");
  for (const pid of lingeringGroups) terminateGroup(pid, "SIGKILL");
  server.close(() => {
    cleanupFiles();
    process.exit(0);
  });
}, 2000);
monitor.unref?.();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    clearInterval(monitor);
    for (const child of active) terminate(child, "SIGKILL");
    for (const pid of lingeringGroups) terminateGroup(pid, "SIGKILL");
    server.close(() => {
      cleanupFiles();
      process.exit(0);
    });
  });
}
