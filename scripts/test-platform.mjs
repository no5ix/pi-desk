import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export async function linkDirectory(target, path) {
  await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
}

async function detectFileSymlinks() {
  if (process.platform !== "win32") return true;
  const probe = await mkdtemp(join(tmpdir(), "pi-web-link-probe-"));
  try {
    const target = join(probe, "target.txt");
    await writeFile(target, "probe");
    await symlink(target, join(probe, "link.txt"), "file");
    return true;
  } catch (error) {
    if (error.code !== "EPERM") throw error;
    return false;
  } finally {
    await rm(probe, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

export const fileSymlinksAvailable = await detectFileSymlinks();
export const fileSymlinkSkip = fileSymlinksAvailable ? false
  : "Windows file symlinks require Developer Mode or the symlink privilege";

export async function assertOwnerOnlyMode(path, expected = 0o600) {
  const info = await stat(path);
  // Windows reports DOS attributes through mode; it does not implement POSIX permissions.
  if (process.platform !== "win32") assert.equal(info.mode & 0o777, expected);
  assert.ok(info.isFile());
}

/** True when `candidate` is `ancestor` or inside it. */
function isInside(candidate, ancestor) {
  const rel = relative(resolve(ancestor), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export async function fixtureDir(prefix) {
  const temp = resolve(tmpdir());
  const home = resolve(homedir());
  // Ancestor-scanning trust tests must not inherit trust-requiring resources from
  // any ancestor: the developer's ~/.agents/skills, and the checkout itself (this
  // repo's own .pi/mcp.json and .pi/skills make every folder under it
  // trust-requiring). The system temp directory is usable only when it sits
  // outside both; otherwise fall back to ~/.cache, whose ancestors hold no
  // trust-requiring resources either (~/.agents/skills is excluded by the SDK's
  // own user-skills check).
  const usableTemp = !isInside(temp, home) && !isInside(temp, resolve(process.cwd()));
  const base = usableTemp ? temp : join(home, ".cache", "pi-web-fixtures");
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, prefix));
}

const shellQuote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

let nativeBashDirectory;

export function useGitBashForTests(t) {
  if (process.platform !== "win32") return;
  if (!nativeBashDirectory) {
    const gitExec = execFileSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).trim();
    const bash = resolve(gitExec, "../../..", "bin/bash.exe");
    accessSync(bash);
    nativeBashDirectory = dirname(bash);
  }
  // Git installed outside Program Files is otherwise missed by the SDK,
  // which can select a WindowsApps WSL alias that cannot use Windows paths.
  const previous = process.env.PATH;
  process.env.PATH = `${nativeBashDirectory};${previous ?? ""}`;
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
}

/** SDK !commands use a POSIX shell; Windows tests explicitly select native Git Bash. */
export function markerCommand(marker, output) {
  const code = `require('node:fs').writeFileSync(${JSON.stringify(marker.replaceAll("\\", "/"))}, 'ran');process.stdout.write(${JSON.stringify(output)})`;
  return `!${shellQuote(process.execPath.replaceAll("\\", "/"))} -e ${shellQuote(code)}`;
}

/**
 * The environment names that hand a process a working model provider.
 *
 * The Pi desktop app's shell exports the signed-in provider's whole environment (`ANTHROPIC_API_KEY`,
 * `ANTHROPIC_BASE_URL`, `PI_MODEL`, ...), so a test that assumes "this session has no usable model"
 * passes in CI and fails from that shell. One pattern, shared by every test that must start a session
 * with no model - the list is the fixture, and a second copy drifts.
 */
export const PROVIDER_ENV_PATTERN = /(^|_)(API_KEY|API_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|SECRET_ACCESS_KEY|SECRET_KEY|BASE_URL|ENDPOINT|WIRE_API|_MODEL|_MODELS|_MODEL_OVERRIDES)$|^(ANTHROPIC|CLAUDE|OPENAI|OPENROUTER|GOOGLE|GEMINI|VERTEX|AWS|AZURE|XAI|MISTRAL|DEEPSEEK|ZAI|GROQ|QWEN|NVIDIA|DASHSCOPE|ZENMUX|MOONSHOT|MINIMAX|TOGETHER|FIREWORKS|CEREBRAS|COHERE|PERPLEXITY|SILICONFLOW|HUGGINGFACE|BEDROCK|PI_MODEL|PI_PROVIDER|PI_REASONING_LEVEL)/;

/** A copy of `env` with every provider credential removed, for a child process that must have no model. */
export function providerFreeEnv(env = process.env) {
  const clean = { ...env };
  for (const name of Object.keys(clean)) {
    if (PROVIDER_ENV_PATTERN.test(name)) delete clean[name];
  }
  return clean;
}
