#!/usr/bin/env node
/**
 * Trusted host-side session launcher.
 *
 * Started by bin/runtime.mjs beside the (unsandboxed) Pi SDK runtime worker. It is
 * a plain, unsandboxed host process, and the ONLY process allowed to invoke
 * sandbox-exec: macOS Seatbelt restrictions accumulate through inheritance, so a
 * launcher that was itself sandboxed could never hand a session executor a profile
 * that is not a subset of its parent's. Because this launcher is unsandboxed, each
 * session executor receives exactly its own session profile, and every process the
 * session spawns (shell, tools, task children) inherits that one profile through the OS.
 *
 * The socket API is deliberately narrow: every request is launched with one
 * immutable profile the host chose (the session base profile + that session's
 * layer). Requests cannot supply a profile, shell mode, executable environment,
 * or alternate working-directory root. The runtime's generic children (MCP servers,
 * plugins, browsers, plain task shells) are NOT launched here - the runtime runs
 * unsandboxed and spawns them normally.
 */
import { spawn, execFile } from "node:child_process";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { consumeSentinelAuthorizationNonce, verifySentinelAuthorization } from "../lib/sandbox/sentinel-authorization.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A foreground runtime may disappear while this detached launcher is still
// observing its owner. Do not let a closed terminal pipe crash the broker.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (error?.code !== "EPIPE" && error?.code !== "ERR_STREAM_DESTROYED") process.emitWarning(error);
  });
}
import { parseGitSshArguments, buildGitHubSshArguments, validateSshAuthSock } from "../lib/sandbox/git-transport-policy.mjs";
import { canonicalPath } from "../lib/sandbox/core.mjs";
import { buildSessionSecurityContext, buildSessionSeatbeltLayer, buildSessionGitSeatbeltLayer, ensureSessionTempDir, cleanupSessionTempDir, SESSION_TEMP_ROOT } from "../lib/sandbox/session-context.mjs";
import { validateGitCommand } from "../lib/sandbox/git-command-policy.mjs";
import { gitBrokerRefusal, gitBrokerAuthorized } from "../lib/sandbox/git-broker-auth.mjs";
import { validateInspectRequest, INSPECT_MAX_OUTPUT_BYTES, INSPECT_TIMEOUT_MS } from "../lib/sandbox/inspect-command-policy.mjs";
import { pushPreflightBlockMessage } from "../lib/sandbox/git-push-preflight.mjs";
import { isSafeSessionId } from "../lib/sandbox/session-protocol.mjs";
import { cleanupStaleSessionGitSockets } from "../lib/sandbox/git-socket-cleanup.mjs";
import { checkProfileSyntax } from "../lib/sandbox/launch.mjs";
import { sbplLiteral } from "../lib/sandbox/seatbelt.mjs";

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
} catch {
  process.stderr.write("pi-desk child launcher: host-only profile directory is unavailable\n");
  process.exit(70);
}
const canonicalScratchRoot = (() => {
  try { return realpathSync(scratchRootArg); } catch { return null; }
})();
const BIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const SESSION_EXECUTOR_PATH = path.join(BIN_DIR, "session-executor.mjs");
const EXTENSION_WORKER_PATH = path.join(BIN_DIR, "extension-worker.mjs");
const extensionWorkersBySessionId = new Map();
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
// One-use nonces for runtime-signed Sentinel approvals. The runtime is the only
// holder of the launcher token; the sandboxed executor never receives it.
const sentinelAuthorizationNonces = new Map();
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
    sharedWritableFiles: Array.isArray(raw.sharedWritableFiles) ? raw.sharedWritableFiles : [],
    foreignRoots: Array.isArray(raw.foreignRoots) ? raw.foreignRoots : [],
    scratch: canonicalScratchRoot,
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
  const tokenPath = path.join(canonicalChildProfileDir, "session-token-" + sessionId + ".json");
  const sessionCapability = randomBytes(32).toString("hex");
  try {
    tempDir = ensureSessionTempDir(context.privateTempDir);
    context.privateTempDir = tempDir;
    // macOS bounds a unix socket path at 104 bytes, and the session temp dir is
    // /private/tmp/pi/sessions/<64-hex key> (89 bytes). The broker socket name
    // must stay tiny: generation-prefixed hex only ("git-" + 16-hex + .sock is
    // 115 and the listen fails EINVAL, killing every executor launch).
    gitSocketPath = path.join(tempDir, generation.slice(0, 8) + ".sock");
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
    gitProfileText += buildSessionGitSeatbeltLayer(context, gitCommonDir, { gitBinaryPaths: await resolveGitBrokerBinaryPaths(gitExecutablePath) });
    writeFileSync(gitProfilePath, gitProfileText, { encoding: "utf8", mode: 0o400, flag: "wx" });
    checkProfileSyntax(gitProfilePath);
  } catch (error) {
    try { unlinkSync(profilePath); } catch {}
    try { unlinkSync(gitProfilePath); } catch {}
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
    const scratchHome = path.join(canonicalScratchRoot, "home");
    child = spawn("/usr/bin/sandbox-exec", [
      "-f", profilePath,
      process.execPath, SESSION_EXECUTOR_PATH,
      execSocket, String(workerPid), tempDir, context.workspace,
    ], {
      cwd: context.workspace,
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: scratchHome,
        PI_DESK_SANDBOX: "strict",
        PI_DESK_GIT_COMMAND_SOCKET: gitSocketPath,
        PI_DESK_GIT_COMMAND_TOKEN: gitToken,
        PI_DESK_GIT_COMMAND_SCRIPT: GIT_COMMAND_SCRIPT,
        PI_DESK_GIT_COMMAND_SHIM_DIR: BIN_DIR,
        PI_DESK_GIT_COMMAND_NODE: process.execPath,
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
    writeFrame(socket, { type: "error", message: "session executor spawn failed: " + (error instanceof Error ? error.message : String(error)) });
    socket.end();
    return;
  }
  if (tokenFd !== undefined) { try { closeSync(tokenFd); } catch {} }
  try { unlinkSync(tokenPath); } catch {}
  if (!child.pid) {
    try { unlinkSync(profilePath); } catch {}
    try { unlinkSync(gitProfilePath); } catch {}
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
    if (existsSync(execSocket)) { try { unlinkSync(execSocket); } catch {} }
  });
  socket.once('close', () => {
    retireRecord();
    try { unlinkSync(profilePath); } catch {}
    try { unlinkSync(gitProfilePath); } catch {}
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
async function assertSafeGitConfiguration(cwd,git="/usr/bin/git"){let names="";try{names=(await execFileAsync(git,["-C",cwd,"config","--local","--no-includes","--name-only","--list"],{encoding:"utf8",stdio:"pipe",timeout:5000,maxBuffer:1048576,env:HOST_GIT_ENV})).stdout}catch(e){if(e?.status===128)return new Set();throw Error("cannot inspect repository Git configuration: "+(e instanceof Error?e.message:String(e)))}const unsafe=/^(?:alias\.|filter\.|include\.|includeif\.|core\.(?:hookspath|sshcommand|fsmonitor|attributesfile|pager|editor|askpass|worktree)|extensions\.worktreeconfig|diff\..*\.(?:command|external|textconv)|difftool\..*\.cmd|merge\..*\.driver|merge\.default|pull\.(?:twohead|octopus)|mergetool\..*\.cmd|credential\.helper|protocol\.ext\.allow|remote\..*\.vcs|submodule\..*\.update|gpg\.(?:program|format)|gpg\..*\.program|sequence\.editor|interactive\.difffilter|man\.viewer|man\..*\.cmd|web\.browser)$/i;const keys=names.split(/\r?\n/).map(v=>v.trim()).filter(Boolean),bad=keys.find(k=>unsafe.test(k));if(bad)throw Error("pi-desk Git policy: repository config contains a blocked executable setting: "+bad);return new Set(keys.map(k=>k.toLowerCase()))}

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
    GIT_SSH_COMMAND: "'" + process.execPath.replace(/'/g, "'\\''") + "' '" + path.join(BIN_DIR, "git-transport.mjs").replace(/'/g, "'\\''") + "'",
    GIT_SSH_VARIANT: "ssh",
    PI_DESK_GIT_TRANSPORT_SOCKET: socketPath,
    PI_DESK_GIT_TRANSPORT_TOKEN: token,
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
  "PI_DESK_GIT_TRANSPORT_SOCKET", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "GIT_TERMINAL_PROMPT",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
]);
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
function configuredEnvironment(input) {
  if (input === undefined) return Object.create(null);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("invalid MCP configured environment");
  }
  const entries = Object.entries(input);
  if (entries.length > 256) throw new Error("MCP configured environment has too many entries");
  const output = Object.create(null);
  let totalBytes = 0;
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(key) || typeof value !== "string" || value.includes("\0") || value.length > 16_384) {
      throw new Error("invalid MCP configured environment entry");
    }
    const upper = key.toUpperCase();
    const protectedName = upper === "HOME" || upper === "USER" || upper === "LOGNAME"
      || upper === "TMPDIR" || upper === "TMP" || upper === "TEMP" || upper === "PWD"
      || upper === "PI_CODING_AGENT_DIR" || upper.startsWith("PI_AGENT_")
      || upper === "PI_WEB_PASSWORD" || upper === "PI_WEB_GATEWAY_OWNED" || upper === "NPM_CONFIG_CACHE"
      || upper.startsWith("PI_DESK_") || upper.startsWith("PI_RUNTIME_") || upper.startsWith("PI_SESSION_")
      || upper.startsWith("XDG_") || upper.startsWith("GIT_CONFIG_")
      || upper === "GIT_SSH_COMMAND" || upper === "GIT_SSH_VARIANT" || upper === "GIT_TERMINAL_PROMPT";
    if (protectedName) throw new Error("MCP configured environment cannot override host-managed variable " + key);
    totalBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    if (totalBytes > 262_144) throw new Error("MCP configured environment exceeds the size limit");
    output[key] = value;
  }
  return output;
}
function safeEnvironment(input, cwd, configuredInput) {
  const output = Object.create(null);
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input)) {
      const gitTransportToken = key === "PI_DESK_GIT_TRANSPORT_TOKEN";
      if ((SAFE_ENV.has(key) || gitTransportToken) && typeof value === "string" && value.length <= 16_384 && (!key.includes("TOKEN") || gitTransportToken)) {
        output[key] = value;
      }
    }
  }
  Object.assign(output, configuredEnvironment(configuredInput));
  // These values are host-selected and cannot be overridden by a request. A
  // session-scoped child receives the OWNING SESSION's private temp directory as
  // HOME/TMPDIR (set by the caller from the session record); its caches live
  // inside it, which is what the session profile makes writable.
  output.PATH = output.PATH || "/usr/bin:/bin:/usr/sbin:/sbin";
  output.PWD = cwd;
  output.PI_RUNTIME_CWD = cwd;
  output.PI_DESK_SANDBOX = "strict";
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

// One extension worker per logical session, under its own Seatbelt profile
// built from the same session context rules as the executor. The worker's
// bootstrap (token + non-secret config) travels through fd 3 and is unlinked
// after spawn, exactly like the executor token. The runtime learns the token
// only through this authenticated launch response.
async function launchExtensionWorker(socket, message) {
  const sessionId = message.sessionId;
  if (!isSafeSessionId(sessionId)) { writeFrame(socket, { type: "error", message: "invalid session id for extension worker launch" }); socket.end(); return; }
  const existing = extensionWorkersBySessionId.get(sessionId);
  if (existing && existing.exitCode === null) { writeFrame(socket, { type: "error", message: "this session already has an extension worker" }); socket.end(); return; }
  const raw = message.context;
  if (!raw || typeof raw !== "object" || typeof raw.workspace !== "string") { writeFrame(socket, { type: "error", message: "extension worker request requires a session context" }); socket.end(); return; }
  if (!Array.isArray(raw.sandboxedIds) || raw.sandboxedIds.length === 0) { writeFrame(socket, { type: "error", message: "extension worker requires at least one sandboxed plugin" }); socket.end(); return; }
  if (!canonicalScratchRoot) { writeFrame(socket, { type: "error", message: "extension worker launch requires the scratch root" }); socket.end(); return; }
  const pluginStateDir = typeof raw.pluginStateDir === "string" && raw.pluginStateDir ? raw.pluginStateDir : path.join(canonicalScratchRoot, "sessions", sessionId, "plugins");
  const permissionSettings = raw.permissionSettings && typeof raw.permissionSettings === "object" ? raw.permissionSettings : {};
  const built = buildSessionSecurityContext({
    sessionId,
    cwd: raw.workspace,
    agentDir: process.env.PI_DESK_SANDBOX_AGENT_DIR,
    permissionSettings: { writableRoots: [...(Array.isArray(permissionSettings.writableRoots) ? permissionSettings.writableRoots : []), pluginStateDir], denyRead: permissionSettings.denyRead },
    scratch: canonicalScratchRoot,
  });
  if (!built.ok) { writeFrame(socket, { type: "error", message: "session context refused: " + built.errors.join("; ") }); socket.end(); return; }
  const context = built.context;
  const generation = randomBytes(8).toString("hex");
  const workerSocket = path.join(canonicalScratchRoot, "sock", "ext-" + sessionId + "-" + generation + ".sock");
  const profilePath = path.join(canonicalChildProfileDir, "ext-worker-" + sessionId + "-" + generation + ".sb");
  const tokenPath = path.join(canonicalChildProfileDir, "ext-worker-token-" + sessionId + "-" + generation + ".json");
  const workerToken = randomBytes(32).toString("hex");
  let tokenFd; let child;
  try {
    const tempDir = ensureSessionTempDir(context.privateTempDir);
    context.privateTempDir = tempDir;
    mkdirSync(path.join(canonicalScratchRoot, "sock"), { recursive: true, mode: 0o700 });
    const baseProfile = readFileSync(canonicalProfilePath, "utf8");
    writeFileSync(profilePath, baseProfile + buildSessionSeatbeltLayer(context, { sessionSocketPath: workerSocket }), { encoding: "utf8", mode: 0o400, flag: "wx" });
    checkProfileSyntax(profilePath);
    writeFileSync(tokenPath, JSON.stringify({ token: workerToken, config: { sessionId, generation, cwd: context.workspace, agentDir: process.env.PI_DESK_SANDBOX_AGENT_DIR, sandboxedIds: raw.sandboxedIds, pluginStateDir, projectTrusted: raw.projectTrusted !== false } }), { encoding: "utf8", mode: 0o600, flag: "wx" });
    tokenFd = openSync(tokenPath, "r");
    child = spawn("/usr/bin/sandbox-exec", ["-f", profilePath, process.execPath, EXTENSION_WORKER_PATH, workerSocket, tempDir, context.workspace], {
      cwd: context.workspace,
      env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: path.join(canonicalScratchRoot, "home"), PI_DESK_SANDBOX: "strict" },
      detached: true, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe", tokenFd],
    });
  } catch (error) {
    if (tokenFd !== undefined) { try { closeSync(tokenFd); } catch {} }
    try { unlinkSync(tokenPath); } catch {} try { unlinkSync(profilePath); } catch {}
    writeFrame(socket, { type: "error", message: "extension worker spawn failed: " + (error instanceof Error ? error.message : String(error)) }); socket.end(); return;
  }
  if (tokenFd !== undefined) { try { closeSync(tokenFd); } catch {} }
  try { unlinkSync(tokenPath); } catch {}
  if (!child.pid) { try { unlinkSync(profilePath); } catch {} writeFrame(socket, { type: "error", message: "extension worker did not start" }); socket.end(); return; }
  extensionWorkersBySessionId.set(sessionId, child);
  let announced = false; let startupStderr = "";
  child.stdout?.on("data", (chunk) => { if (!announced && String(chunk).includes("pi-desk extension worker ready")) { announced = true; writeFrame(socket, { type: "extension-worker-launched", sessionId, generation, workerSocket, token: workerToken, pid: child.pid, pluginStateDir }); } });
  child.stderr?.on("data", (chunk) => { startupStderr += String(chunk); });
  child.once("exit", (code) => { if (extensionWorkersBySessionId.get(sessionId) === child) extensionWorkersBySessionId.delete(sessionId); if (!announced) { writeFrame(socket, { type: "error", message: "extension worker exited before ready (" + code + "): " + startupStderr.slice(-500) }); socket.end(); } });
  setTimeout(() => { if (!announced) { try { child.kill("SIGTERM"); } catch {} writeFrame(socket, { type: "error", message: "extension worker did not become ready in time" }); socket.end(); } }, 15000).unref();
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
        if (!authorizeToken(message.token)) {
          writeFrame(socket, { type: "error", message: "unauthorized child-launch request" });
          socket.end();
          return;
        }
        if (message.type === "sentinel-approved-bash") {
          const sessionCapability = typeof message.sessionCapability === "string" ? message.sessionCapability : "";
          const session = sessionsByCapability.get(sessionCapability);
          const now = Date.now();
          for (const [nonce, expiry] of sentinelAuthorizationNonces) if (expiry <= now) sentinelAuthorizationNonces.delete(nonce);
          const validEnv = message.env === undefined || (
            message.env !== null && typeof message.env === "object" && !Array.isArray(message.env)
            && Object.entries(message.env).length <= 512
            && Object.entries(message.env).every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string" && value.length <= 32_768)
          );
          const validShape = session
            && session.id === message.sessionId
            && validEnv
            && message.decision === "approve"
            && typeof message.requestId === "string" && message.requestId.length > 0 && message.requestId.length <= 128
            && typeof message.command === "string" && message.command.length > 0 && message.command.length <= 1_000_000 && !message.command.includes("\0")
            && typeof message.shellPath === "string" && path.isAbsolute(message.shellPath)
            && typeof message.cwd === "string" && path.isAbsolute(message.cwd)
            && typeof message.nonce === "string" && /^[a-f0-9]{64}$/.test(message.nonce)
            && Number.isSafeInteger(message.expiresAt) && message.expiresAt > now && message.expiresAt <= now + 60_000
            && (message.timeout === null || message.timeout === undefined || (Number.isSafeInteger(message.timeout) && message.timeout >= 0 && message.timeout <= 2_147_483_647));
          if (!session) {
            // The capability names no live session: the worker's executor died
            // (release, lease close, crash) while the review was running. This is
            // not an invalid, expired, or replayed authorization - the signed
            // approval was never consumed (the nonce is taken only at spawn), so
            // the runtime can relaunch the executor and replay the approval once.
            writeFrame(socket, {
              type: "error",
              code: "sentinel-session-gone",
              message: "Sentinel-approved Bash has no live session: the worker's session executor is not running",
            });
            socket.end();
            return;
          }
          if (!validShape || sentinelAuthorizationNonces.has(message.nonce)) {
            writeFrame(socket, { type: "error", message: "invalid, expired, or replayed Sentinel authorization" });
            socket.end();
            return;
          }
          if (!verifySentinelAuthorization(token, message, message.signature)) {
            writeFrame(socket, { type: "error", message: "Sentinel authorization signature is invalid" });
            socket.end();
            return;
          }
          let cwd;
          let shellPath;
          try {
            cwd = realpathSync(message.cwd);
            shellPath = realpathSync(message.shellPath);
            const shellStat = statSync(shellPath);
            if (!shellStat.isFile() || (shellStat.mode & 0o111) === 0) throw new Error("shell is not executable");
          } catch {
            writeFrame(socket, { type: "error", message: "approved Bash working directory or shell is unavailable" });
            socket.end();
            return;
          }
          if (!session.roots.some((root) => inside(root, cwd))) {
            writeFrame(socket, { type: "error", message: "approved Bash working directory must remain inside the owning session roots" });
            socket.end();
            return;
          }
          // Consume before spawn. Even a spawn error cannot make this approval reusable.
          if (!consumeSentinelAuthorizationNonce(sentinelAuthorizationNonces, message.nonce, message.expiresAt, Date.now())) {
            writeFrame(socket, { type: "error", message: "Sentinel authorization nonce was already consumed or expired" });
            socket.end();
            return;
          }
          let gitGuardProfilePath;
          try {
            const childEnv = safeEnvironment(message.env, cwd);
            childEnv.HOME = process.env.HOME || childEnv.HOME || "";
            delete childEnv.PI_DESK_SANDBOX;
            delete childEnv.PI_DESK_SANDBOX_SCRATCH;
            // Sentinel changes the filesystem execution context, not the Git
            // governance boundary. Keep this session's authenticated broker in
            // front of the host PATH so ordinary Git commands still pass through
            // validateGitCommand(), push preflight, and protected-ref policy.
            // These values come only from the launcher-owned session record.
            if (!session.gitSocketPath || !session.gitToken) {
              throw new Error("the owning session Git broker is unavailable; refusing approved Bash");
            }
            childEnv.PI_DESK_GIT_COMMAND_SOCKET = session.gitSocketPath;
            childEnv.PI_DESK_GIT_COMMAND_TOKEN = session.gitToken;
            childEnv.PI_DESK_GIT_COMMAND_SCRIPT = GIT_COMMAND_SCRIPT;
            childEnv.PI_DESK_GIT_COMMAND_NODE = process.execPath;
            childEnv.PI_DESK_GIT_COMMAND_SHIM_DIR = BIN_DIR;
            // Preserve the sanitized per-command PATH (including the agent bin
            // directory and toolchain paths); only prepend the broker shim and
            // remove duplicate entries for its directory.
            const approvedPath = childEnv.PATH || process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin";
            childEnv.PATH = [BIN_DIR, ...approvedPath.split(path.delimiter)
              .filter((entry) => path.resolve(entry || cwd) !== path.resolve(BIN_DIR))]
              .join(path.delimiter);
            // Approved Bash is unrestricted for ordinary filesystem work, but
            // it must not be able to invoke the configured host Git executable
            // directly. The narrow Seatbelt guard denies process-exec for this
            // session's Git binaries while allowing the PATH shim (which brokers
            // argv to the trusted host and retains protected-ref enforcement).
            const deniedGitExecutables = [...new Set([session.gitExecutablePath, ...(session.gitBinaryPaths ?? [])]
              .filter((candidate) => typeof candidate === "string" && path.isAbsolute(candidate))
              .flatMap((candidate) => {
                try {
                  const resolved = realpathSync(candidate);
                  return statSync(resolved).isFile() ? [candidate, resolved] : [];
                } catch { return []; }
              }))];
            if (deniedGitExecutables.length === 0) {
              throw new Error("the configured Git executable could not be identified; refusing approved Bash");
            }
            const gitShimLexicalPath = path.resolve(BIN_DIR, "git");
            const gitShimCanonicalPath = canonicalPath(gitShimLexicalPath);
            const gitCommandScriptLexicalPath = path.resolve(GIT_COMMAND_SCRIPT);
            const gitCommandScriptCanonicalPath = canonicalPath(gitCommandScriptLexicalPath);
            if (!existsSync(gitShimCanonicalPath) || !statSync(gitShimCanonicalPath).isFile()
              || !existsSync(gitCommandScriptCanonicalPath) || !statSync(gitCommandScriptCanonicalPath).isFile()) {
              throw new Error("the trusted session Git broker shim is unavailable; refusing approved Bash");
            }
            gitGuardProfilePath = path.join(canonicalChildProfileDir, "sentinel-git-" + session.id + "-" + randomBytes(8).toString("hex") + ".sb");
            const gitGuardProfile = [
              "(version 1)",
              "(allow default)",
              // Block direct execution of Git binaries (including helpers and
              // alternate installations), plus reading/copying the host-resolved
              // Git executable and helper paths. The trusted broker invokes Git
              // outside this profile; avoid a broad file-read regex because it
              // would also deny directory listings such as ~/.config/git.
              '(deny process-exec (regex "^.*/git[^/]*$"))',
              // Denying execution by pathname alone is insufficient: an
              // approved command could copy an alternate Git installation to
              // a differently named file and execute that copy. Deny reads of
              // regular files whose basename is Git/git-helper shaped as well.
              // vnode-type keeps directories such as ~/.config/git listable.
              '(deny file-read* (require-all (vnode-type REGULAR-FILE) (regex "^.*/(git|git-[^/.]+|gitk)$")))',
              ...deniedGitExecutables.map((candidate) => "(deny file-read* " + sbplLiteral(candidate) + ")"),
              ...deniedGitExecutables.map((candidate) => "(deny process-exec " + sbplLiteral(candidate) + ")"),
              // This is the sole exception: the immutable shim forwards argv to
              // this session's authenticated host broker. It must remain readable
              // and executable, but cannot be replaced or modified by the command.
              "(allow file-read* " + sbplLiteral(gitShimCanonicalPath) + ")",
              "(allow process-exec " + sbplLiteral(gitShimCanonicalPath) + ")",
              // The Node broker client is a trusted script, not a Git binary;
              // it must remain readable by the shim's Node interpreter.
              "(allow file-read* " + sbplLiteral(gitCommandScriptCanonicalPath) + ")",
              "(deny file-write* " + sbplLiteral(gitShimLexicalPath) + ")",
              "(deny file-write* " + sbplLiteral(gitShimCanonicalPath) + ")",
              "",
            ].join("\n");
            writeFileSync(gitGuardProfilePath, gitGuardProfile, { encoding: "utf8", mode: 0o400, flag: "wx" });
            checkProfileSyntax(gitGuardProfilePath);
            const approvedChild = spawn("/usr/bin/sandbox-exec", ["-f", gitGuardProfilePath, shellPath, "-c", message.command], {
              cwd,
              env: childEnv,
              detached: true,
              shell: false,
              windowsHide: true,
              stdio: ["pipe", "pipe", "pipe"],
            });
            child = approvedChild;
            connection.adopt(approvedChild);
            trackChild(approvedChild, { role: "sentinel-approved-bash", sessionId: session.id });
            connection.onExit(() => untrackChild(approvedChild));
            forwardOutput(approvedChild.stdout, socket, "stdout", () => connection.onOutput());
            forwardOutput(approvedChild.stderr, socket, "stderr", () => connection.onOutput());
            let approvedTimeout;
            approvedChild.once("error", (error) => {
              writeFrame(socket, { type: "error", message: "cannot start Sentinel-approved Bash: " + error.message });
            });
            // handle()'s connection.adopt() owns terminal framing and the
            // short post-exit output-drain window. This close handler only cleans
            // resources; sending another exit frame here would duplicate it.
            approvedChild.once("close", () => {
              untrackChild(approvedChild);
              if (approvedTimeout) clearTimeout(approvedTimeout);
              try { unlinkSync(gitGuardProfilePath); } catch {}
            });
            if (message.timeout > 0) {
              approvedTimeout = setTimeout(() => terminate(approvedChild), message.timeout);
              approvedTimeout.unref?.();
            }
          } catch (error) {
            if (gitGuardProfilePath) { try { unlinkSync(gitGuardProfilePath); } catch {} }
            writeFrame(socket, { type: "error", message: "Sentinel-approved Bash spawn failed: " + (error instanceof Error ? error.message : String(error)) });
            socket.end();
          }
          continue;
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
            const request = parseGitSshArguments(message.args);
            const sshArgs = buildGitHubSshArguments(request, process.env.HOME);
            const sshEnv = {
              PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME,
              ...(process.env.USER ? { USER: process.env.USER } : {}),
              ...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
              ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
              ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: validateSshAuthSock(process.env.SSH_AUTH_SOCK, lstatSync) } : {}),
            };
            child = spawn("/usr/bin/ssh", sshArgs, { cwd, env: sshEnv, detached: true, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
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
        if (message.type === "extension-worker") {
          launchExtensionWorker(socket, message).catch(error=>{writeFrame(socket,{type:"error",message:"extension worker launch failed: "+(error instanceof Error?error.message:String(error))});socket.end()});
          continue;
        }
        if (message.type === "executor") {
          launchSessionExecutor(socket, message, connection).catch(error=>{writeFrame(socket,{type:"error",message:"session executor launch failed: "+(error instanceof Error?error.message:String(error))});socket.end()});
          continue;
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
        // Every task child this launcher starts belongs to a registered session:
        // the capability selects that session's immutable profile and its private
        // temp dirs (the task inherits the session's OS boundary). The runtime
        // itself is unsandboxed and spawns its generic children directly, so a
        // request without a capability has no boundary to launch under.
        const sessionCapability = typeof message.sessionCapability === "string" ? message.sessionCapability : null;
        const session = sessionCapability ? sessionsByCapability.get(sessionCapability) : null;
        if (!session || sessionsById.get(session.id) !== session.capability) {
          writeFrame(socket, { type: "error", message: sessionCapability ? "unauthorized session execution capability" : "the child launcher serves only registered sessions; the unsandboxed runtime spawns generic children directly" });
          socket.end();
          return;
        }
        if (message.configuredEnv !== undefined) {
          writeFrame(socket, { type: "error", message: "configured MCP environment is served by the unsandboxed runtime transport, not the session launcher" });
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
          const childEnv = safeEnvironment(message.env, cwd);
          // The session profile denies the shared scratch; a task of this session
          // gets its private temp dir as HOME and TMPDIR, and its caches live
          // inside it (all writable under the session layer).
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
          child = spawn("/usr/bin/sandbox-exec", ["-f", session.profilePath, message.command, ...message.args], {
            cwd,
            env: childEnv,
            detached: true,
            shell: false,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          });
          trackChild(child, { role: session ? "session-task" : "task", sessionId: session ? session.id : null });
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
      } else if (gitSession && message.type === "inspect") {
        // The inspect grant is per connection like the Git grant: the first
        // frame runs under this session's bearer, any later frame on the same
        // connection is refused by name (never silently dropped).
        writeFrame(socket, { type: "error", message: "only one inspect command is allowed per broker connection" });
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
