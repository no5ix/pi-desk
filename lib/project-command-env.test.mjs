import { scrubGitShimFromPath } from "../scripts/test-git.mjs";
scrubGitShimFromPath();

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { delimiter, join, resolve } from "node:path";
import test, { beforeEach } from "node:test";
import { useGitBashForTests } from "../scripts/test-platform.mjs";
import {
  DefaultResourceLoader,
  createBashToolDefinition,
  createLocalBashOperations,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

beforeEach(useGitBashForTests);

const {
  cachedShellOperations,
  createProjectCommandBashExtension,
  createProjectCommandBashOperations,
  preferUserBashExtension,
  sanitizeProjectCommandEnvironment,
} = await createJiti(import.meta.url).import("./project-command-env.ts");

const HOST_ENVIRONMENT = {
  PORT: "30141",
  NODE_ENV: "production",
  NEXT_RUNTIME: "nodejs",
  NEXT_PRIVATE_WORKER: "1",
  PATH: "/usr/local/bin:/usr/bin",
  HOME: "/home/pi",
  HTTPS_PROXY: "http://proxy.example",
  OPENROUTER_API_KEY: "secret",
  PI_USER_SETTING: "preserved",
  PI_WEB_PASSWORD: "web-login-password",
};

test("sanitizes host variables using platform casing rules", () => {
  assert.deepEqual(
    sanitizeProjectCommandEnvironment(HOST_ENVIRONMENT, "linux"),
    {
      PATH: HOST_ENVIRONMENT.PATH,
      HOME: HOST_ENVIRONMENT.HOME,
      HTTPS_PROXY: HOST_ENVIRONMENT.HTTPS_PROXY,
      OPENROUTER_API_KEY: HOST_ENVIRONMENT.OPENROUTER_API_KEY,
      PI_USER_SETTING: HOST_ENVIRONMENT.PI_USER_SETTING,
    },
  );
  assert.deepEqual(
    sanitizeProjectCommandEnvironment(
      {
        Port: "30141",
        node_env: "production",
        Next_Runtime: "nodejs",
        NEXT_PUBLIC_FLAG: "1",
        Pi_Web_Password: "web-login-password",
        Path: "C:\\Windows",
      },
      "win32",
    ),
    { Path: "C:\\Windows" },
  );
  assert.deepEqual(
    sanitizeProjectCommandEnvironment(
      {
        PORT: "30141",
        Port: "project-value",
        NODE_ENV: "production",
        node_env: "project-mode",
        NEXT_RUNTIME: "nodejs",
        Next_Runtime: "project-runtime",
      },
      "linux",
    ),
    {
      Port: "project-value",
      node_env: "project-mode",
      Next_Runtime: "project-runtime",
    },
  );
});

test("agent bash removes host variables while preserving SDK and user environment", async () => {
  const original = {
    PORT: process.env.PORT,
    NODE_ENV: process.env.NODE_ENV,
    NEXT_RUNTIME: process.env.NEXT_RUNTIME,
    NEXT_PRIVATE_WORKER: process.env.NEXT_PRIVATE_WORKER,
    PI_USER_SETTING: process.env.PI_USER_SETTING,
    PI_WEB_PASSWORD: process.env.PI_WEB_PASSWORD,
  };
  Object.assign(process.env, {
    PORT: "30141",
    NODE_ENV: "production",
    NEXT_RUNTIME: "nodejs",
    NEXT_PRIVATE_WORKER: "1",
    PI_USER_SETTING: "preserved",
    PI_WEB_PASSWORD: "web-login-password",
  });

  try {
    const extension = createProjectCommandBashExtension({
      cwd: process.cwd(),
      settings: {
        getShellCommandPrefix: () => undefined,
        getShellPath: () => undefined,
      },
    });
    let registeredTool;
    await extension.factory({
      registerTool(tool) {
        registeredTool = tool;
      },
    });

    const result = await registeredTool.execute(
      "issue-484",
      {
        command: `node -e 'console.log(JSON.stringify({PORT:process.env.PORT,NODE_ENV:process.env.NODE_ENV,NEXT_RUNTIME:process.env.NEXT_RUNTIME,NEXT_PRIVATE_WORKER:process.env.NEXT_PRIVATE_WORKER,PI_USER_SETTING:process.env.PI_USER_SETTING,PI_WEB_PASSWORD:process.env.PI_WEB_PASSWORD,PI_SESSION_ID:process.env.PI_SESSION_ID,PATH:process.env.PATH}))'`,
      },
      undefined,
      undefined,
      {
        model: undefined,
        thinkingLevel: "off",
        sessionManager: {
          getSessionId: () => "session-484",
          getSessionFile: () => undefined,
        },
      },
    );
    const childEnvironment = JSON.parse(result.content[0].text);

    assert.equal(childEnvironment.PORT, undefined);
    assert.equal(childEnvironment.NODE_ENV, undefined);
    assert.equal(childEnvironment.NEXT_RUNTIME, undefined);
    assert.equal(childEnvironment.NEXT_PRIVATE_WORKER, undefined);
    assert.equal(childEnvironment.PI_USER_SETTING, "preserved");
    assert.equal(childEnvironment.PI_WEB_PASSWORD, undefined);
    assert.equal(childEnvironment.PI_SESSION_ID, "session-484");
    assert.ok(childEnvironment.PATH.split(delimiter).includes(join(getAgentDir(), "bin")));
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("agent bash reads current shell settings for every execution", async () => {
  let commandPrefix = "export PI_WEB_PREFIX=first";
  const extension = createProjectCommandBashExtension({
    cwd: process.cwd(),
    settings: {
      getShellCommandPrefix: () => commandPrefix,
      getShellPath: () => undefined,
    },
  });
  let registeredTool;
  await extension.factory({
    registerTool(tool) {
      registeredTool = tool;
    },
  });
  const execute = () => registeredTool.execute(
    "settings-reload",
    { command: "printf %s \"$PI_WEB_PREFIX\"" },
    undefined,
    undefined,
    undefined,
  );

  assert.equal((await execute()).content[0].text, "first");
  commandPrefix = "export PI_WEB_PREFIX=second";
  assert.equal((await execute()).content[0].text, "second");
});

test("the shell operations are reused for one path and rebuilt when it changes", () => {
  let builds = 0;
  const operationsFor = cachedShellOperations((path) => ({ path, build: ++builds }));

  const first = operationsFor(undefined);
  assert.equal(operationsFor(undefined), first, "same path, same operations");
  assert.equal(builds, 1);
  const second = operationsFor("/bin/zsh");
  assert.notEqual(second, first, "a new shell path builds new operations");
  assert.equal(second.path, "/bin/zsh");
  assert.equal(operationsFor("/bin/zsh"), second, "the new path is then cached too");
  assert.equal(builds, 2);
  assert.equal(operationsFor(undefined).build, 3, "returning to the first path rebuilds it");
});

test("the bash extension keeps one operations object across executions until the shell path changes", async () => {
  let shellPath;
  let commandPrefix;
  const extension = createProjectCommandBashExtension({
    cwd: process.cwd(),
    settings: {
      getShellCommandPrefix: () => commandPrefix,
      getShellPath: () => shellPath,
    },
  });
  let registeredTool;
  await extension.factory({ registerTool(tool) { registeredTool = tool; } });
  const execute = (command) => registeredTool.execute(
    "cache-reuse", { command }, undefined, undefined, undefined,
  );

  // The prefix is read per execution, so it changes without a rebuild; the
  // command runs through the cached operations, which still impose the
  // timeout and ceiling the extension was built with.
  commandPrefix = "export PI_WEB_PREFIX=first";
  assert.equal((await execute("printf %s \"$PI_WEB_PREFIX\"")).content[0].text, "first");
  commandPrefix = "export PI_WEB_PREFIX=second";
  assert.equal((await execute("printf %s \"$PI_WEB_PREFIX\"")).content[0].text, "second");
  shellPath = process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).trim(), "../../..", "bin/bash.exe")
    : "/bin/sh";
  assert.equal((await execute("printf ok")).content[0].text, "ok", "a changed shell path still executes");
});

test("direct bash removes host variables and allows explicit project values", async () => {
  const agentBinDir = join(process.cwd(), ".test-agent", "bin");
  const operations = createProjectCommandBashOperations({
    agentBinDir,
    baseEnvironment: {
      ...HOST_ENVIRONMENT,
      PATH: process.env.PATH,
      PI_SESSION_ID: "stale-host-value",
    },
    localOperations: createLocalBashOperations(),
  });
  let output = "";

  await operations.exec(
    `NODE_ENV=test PORT=3200 node -e 'console.log(JSON.stringify({PORT:process.env.PORT,NODE_ENV:process.env.NODE_ENV,NEXT_RUNTIME:process.env.NEXT_RUNTIME,PI_USER_SETTING:process.env.PI_USER_SETTING,PATH:process.env.PATH}))'`,
    process.cwd(),
    { onData: (chunk) => { output += chunk.toString(); } },
  );
  const childEnvironment = JSON.parse(output);

  assert.equal(childEnvironment.PORT, "3200");
  assert.equal(childEnvironment.NODE_ENV, "test");
  assert.equal(childEnvironment.NEXT_RUNTIME, undefined);
  assert.equal(childEnvironment.PI_USER_SETTING, "preserved");
  assert.ok(childEnvironment.PATH.split(delimiter).includes(agentBinDir));
});

test("direct bash preserves execution controls and streaming callbacks", async () => {
  const signal = new AbortController().signal;
  let received;
  let streamed = "";
  const operations = createProjectCommandBashOperations({
    baseEnvironment: HOST_ENVIRONMENT,
    localOperations: {
      async exec(command, cwd, options) {
        received = { command, cwd, options };
        options.onData(Buffer.from("streamed"));
        return { exitCode: 0 };
      },
    },
  });

  await operations.exec("echo ready", "/project", {
    onData: (chunk) => { streamed += chunk.toString(); },
    signal,
    timeout: 12,
  });

  assert.equal(received.command, "echo ready");
  assert.equal(received.cwd, "/project");
  assert.equal(received.options.signal, signal);
  assert.equal(received.options.timeout, 12);
  assert.equal(streamed, "streamed");
});

test("Stop releases a command whose output a surviving process keeps open", async () => {
  let forward;
  let settleLocal;
  const operations = createProjectCommandBashOperations({
    abortSettleGraceMs: 20,
    baseEnvironment: HOST_ENVIRONMENT,
    localOperations: {
      exec(_command, _cwd, options) {
        forward = options.onData;
        // Pi's backend keeps waiting while an inherited pipe is still written to.
        return new Promise((_resolve, reject) => {
          settleLocal = () => reject(new Error("aborted"));
        });
      },
    },
  });
  const controller = new AbortController();
  let streamed = "";
  const execution = operations.exec("python a.py & python b.py & wait", "/project", {
    onData: (chunk) => { streamed += chunk.toString(); },
    signal: controller.signal,
  });

  forward(Buffer.from("before "));
  controller.abort();
  forward(Buffer.from("during "));
  await assert.rejects(execution, { message: "aborted" });
  forward(Buffer.from("after"));
  // The survivor finally exits; its late settlement must go nowhere.
  settleLocal();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(streamed, "before during ");
});

test("Stop keeps pi's own abort result when the process tree dies in time", async () => {
  const piAbortError = new Error("aborted");
  const operations = createProjectCommandBashOperations({
    abortSettleGraceMs: 5_000,
    baseEnvironment: HOST_ENVIRONMENT,
    localOperations: {
      exec(_command, _cwd, options) {
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => setTimeout(() => reject(piAbortError), 10));
        });
      },
    },
  });
  const controller = new AbortController();
  const startedAt = Date.now();
  const execution = operations.exec("python a.py", "/project", {
    onData() {},
    signal: controller.signal,
  });

  controller.abort();
  await assert.rejects(execution, (error) => error === piAbortError);
  assert.ok(Date.now() - startedAt < 1_000);
});

test(
  "Stop ends the bash tool while an escaped descendant keeps writing",
  { skip: process.platform === "win32", timeout: 10_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-bash-abort-"));
    const pidFile = join(directory, "survivor.pid");
    t.after(async () => {
      try {
        process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
      } catch {}
      await rm(directory, { recursive: true, force: true });
    });
    // `detached` puts the writer in its own session, out of reach of the
    // process-group kill, while it still holds the tool's stdout.
    const survivor = [
      "const { spawn } = require('node:child_process');",
      "const writer = spawn(process.execPath, ['-e', 'setInterval(() => console.log(Date.now()), 20)'],",
      "  { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });",
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(writer.pid));`,
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const tool = createBashToolDefinition(directory, {
      operations: createProjectCommandBashOperations({ abortSettleGraceMs: 200 }),
    });
    const controller = new AbortController();
    let outputSeen;
    const outputStarted = new Promise((resolve) => { outputSeen = resolve; });
    const execution = tool.execute(
      "issue-647",
      { command: `node -e ${JSON.stringify(survivor)}` },
      controller.signal,
      (update) => {
        if (update.content[0]?.text) outputSeen();
      },
      undefined,
    );

    await outputStarted;
    const abortedAt = Date.now();
    controller.abort();
    await assert.rejects(execution, /Command aborted$/);

    assert.ok(Date.now() - abortedAt < 3_000);
    // The release came from Pi Web, not from the writer going away.
    const survivorPid = Number(await readFile(pidFile, "utf8"));
    assert.doesNotThrow(() => process.kill(survivorPid, 0));
  },
);

test("a timeout releases a command whose output a surviving process keeps open", async () => {
  let settleLocal;
  const operations = createProjectCommandBashOperations({
    abortSettleGraceMs: 20,
    baseEnvironment: HOST_ENVIRONMENT,
    localOperations: {
      exec() {
        // Pi's timeout killed the tree but an inherited pipe is still written to.
        return new Promise((_resolve, reject) => {
          settleLocal = () => reject(new Error("timeout:0.01"));
        });
      },
    },
  });

  await assert.rejects(
    operations.exec("python a.py", "/project", { onData() {}, timeout: 0.01 }),
    { message: "timeout:0.01" },
  );
  settleLocal();
  await new Promise((resolve) => setImmediate(resolve));
});

test("a command that finishes before its timeout keeps its result", async () => {
  const operations = createProjectCommandBashOperations({
    abortSettleGraceMs: 20,
    baseEnvironment: HOST_ENVIRONMENT,
    localOperations: {
      exec: async () => ({ exitCode: 0 }),
    },
  });

  assert.deepEqual(
    await operations.exec("true", "/project", { onData() {}, timeout: 0.01 }),
    { exitCode: 0 },
  );
  // Nothing may fire after the result: the timer is cleared with the release.
  await new Promise((resolve) => setTimeout(resolve, 60));
});

test(
  "a timeout ends the bash tool while an escaped descendant keeps writing",
  { skip: process.platform === "win32", timeout: 10_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-web-bash-timeout-"));
    const pidFile = join(directory, "survivor.pid");
    t.after(async () => {
      try {
        process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
      } catch {}
      await rm(directory, { recursive: true, force: true });
    });
    const survivor = [
      "const { spawn } = require('node:child_process');",
      "const writer = spawn(process.execPath, ['-e', 'setInterval(() => console.log(Date.now()), 20)'],",
      "  { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });",
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(writer.pid));`,
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const tool = createBashToolDefinition(directory, {
      operations: createProjectCommandBashOperations({ abortSettleGraceMs: 200 }),
    });
    const startedAt = Date.now();

    await assert.rejects(
      tool.execute(
        "issue-647-timeout",
        { command: `node -e ${JSON.stringify(survivor)}`, timeout: 1 },
        undefined,
        undefined,
        undefined,
      ),
      /Command timed out after 1 seconds$/,
    );

    assert.ok(Date.now() - startedAt < 4_000);
    const survivorPid = Number(await readFile(pidFile, "utf8"));
    assert.doesNotThrow(() => process.kill(survivorPid, 0));
  },
);

async function captureOperationEnvironment(options) {
  let environment;
  const operations = createProjectCommandBashOperations({
    ...options,
    localOperations: {
      async exec(_command, _cwd, executionOptions) {
        environment = executionOptions.env;
        return { exitCode: 0 };
      },
    },
  });
  await operations.exec("echo ready", "/project", {
    onData() {},
  });
  return environment;
}

test("direct bash updates the platform PATH key", async () => {
  const agentBinDir = join(process.cwd(), ".test-agent", "bin");
  const cases = [
    {
      options: { agentBinDir, baseEnvironment: { Path: "project-metadata", PATH: "/usr/bin" }, platform: "linux" },
      expected: { Path: "project-metadata", PATH: `${agentBinDir}:/usr/bin` },
    },
    {
      options: { agentBinDir: "C:\\pi-agent\\bin", baseEnvironment: { Path: "C:\\Windows" }, platform: "win32" },
      expected: { Path: "C:\\pi-agent\\bin;C:\\Windows" },
    },
  ];

  for (const { options, expected } of cases) {
    assert.deepEqual(await captureOperationEnvironment(options), expected);
  }
});

test("the project Bash extension prefers the Sentinel-aware host operations relay", async () => {
  let operationsFactoryCalls = 0;
  let selectedShellPath;
  let executedCommand;
  const extension = createProjectCommandBashExtension({
    cwd: process.cwd(),
    settings: {
      getShellCommandPrefix: () => undefined,
      getShellPath: () => "/bin/sh",
    },
    sessionExecution: {
      async getCapability() {
        throw new Error("legacy capability fallback must not be used");
      },
      operations(shellPath) {
        operationsFactoryCalls += 1;
        selectedShellPath = shellPath;
        return createProjectCommandBashOperations({
          shellPath,
          baseEnvironment: HOST_ENVIRONMENT,
          localOperations: {
            async exec(command, _cwd, options) {
              executedCommand = command;
              options.onData(Buffer.from("sentinel relay"));
              return { exitCode: 0 };
            },
          },
        });
      },
    },
  });
  let registeredTool;
  await extension.factory({ registerTool(tool) { registeredTool = tool; } });
  const result = await registeredTool.execute(
    "sentinel-relay",
    { command: "printf hello" },
    undefined,
    undefined,
    undefined,
  );
  assert.equal(operationsFactoryCalls, 1);
  assert.equal(selectedShellPath, "/bin/sh");
  assert.equal(executedCommand, "printf hello");
  assert.match(result.content[0].text, /sentinel relay/);
});

test("a user extension keeps priority over the Pi Web fallback bash tool", async () => {
  const userBash = {
    name: "user-bash",
    factory: (pi) => {
      pi.registerTool({
        name: "bash",
        label: "user bash",
        description: "user override",
        parameters: { type: "object", properties: {} },
        async execute() {
          return { content: [{ type: "text", text: "user override" }], details: undefined };
        },
      });
    },
  };
  const hostBash = createProjectCommandBashExtension({
    cwd: process.cwd(),
    settings: {
      getShellCommandPrefix: () => undefined,
      getShellPath: () => undefined,
    },
  });
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: join(process.cwd(), ".test-agent"),
    extensionFactories: [userBash, hostBash],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionsOverride: (base) => preferUserBashExtension(base),
  });
  await loader.reload();
  const extensions = loader.getExtensions();
  const bashDefinitions = extensions.extensions
    .map((extension) => extension.tools.get("bash")?.definition)
    .filter(Boolean);

  assert.equal(bashDefinitions.length, 1);
  assert.equal(bashDefinitions[0].description, "user override");
  assert.deepEqual(extensions.errors, []);
});

// ── The default command timeout (lib/command-timeout.ts) ─────────────────────
// pi's shell tool has none, and a command that never returns holds the whole agent run:
// one real session spent 7849 seconds on a hung `node e2e/…`. The fork's operations impose
// a bound, and the tool's schema says so, so the model can ask for more.

/**
 * Operations that record the execution options they were handed. The command never
 * settles on its own — that is the point — so each test releases it afterwards, the way
 * pi's spawn does when its own deadline kills the tree.
 */
function recordingOperations(seen, pendings) {
  return {
    exec(_command, _cwd, options) {
      seen.timeout = options.timeout;
      seen.signal = options.signal;
      return new Promise((resolve) => { pendings.push(resolve); });
    },
  };
}

const releaseAll = (pendings) => {
  for (const resolve of pendings) resolve({ exitCode: 0 });
  pendings.length = 0;
};

test("a command with no timeout is spawned with the installation's bound", async () => {
  const seen = {};
  const pendings = [];
  const operations = createProjectCommandBashOperations({
    baseEnvironment: HOST_ENVIRONMENT,
    defaultTimeoutMs: 25 * 60_000,
    localOperations: recordingOperations(seen, pendings),
  });
  void operations.exec("node e2e/slow.mjs", "/project", { onData() {} });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(seen.timeout, 1500, "seconds, as the shell tool counts them, so pi kills the tree at the deadline");
  releaseAll(pendings);
});

test("the registered tool states the ceiling it enforces, not one it does not", async () => {
  // The parameter description is the model's whole contract about timeouts (see
  // lib/command-timeout.ts), so the ceiling the schema names has to be the ceiling the
  // spawn enforces. A model told only "no default timeout" books a day for a probe.
  const extension = createProjectCommandBashExtension({
    cwd: process.cwd(),
    settings: { getShellCommandPrefix: () => undefined, getShellPath: () => undefined },
    defaultTimeoutMs: 25 * 60_000,
    ceilingMs: 10 * 60_000,
  });
  let registered = null;
  extension.factory({
    registerTool(definition) {
      registered = definition;
    },
  });
  assert.ok(registered, "the extension registers the shell tool");
  assert.match(registered.parameters.properties.timeout.description, /No command runs longer than 600 seconds\./);
  assert.match(registered.description, /No command runs longer than 600 seconds\./);

  const seen = {};
  const pendings = [];
  void createProjectCommandBashOperations({
    baseEnvironment: HOST_ENVIRONMENT,
    defaultTimeoutMs: 25 * 60_000,
    ceilingMs: 10 * 60_000,
    localOperations: recordingOperations(seen, pendings),
  }).exec("sleep 9999", "/project", { onData() {}, timeout: 7200 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.timeout, 600, "the schema's ceiling is the spawn's ceiling");
  releaseAll(pendings);
});

test("the timeout the model asked for is the one that runs, up to the ceiling", async () => {
  // A long build is not a hang, so the model's number is honoured — under the ceiling.
  // pi's own schema caps `timeout` only at Node's timer limit, about 24.8 days, so one
  // argument can book a day of the run: in a real session a command that compiled a GUI
  // binary and ran it in the foreground sat silent for 7h41m, and the only thing between
  // the model and that outcome is this clamp. A ceiling under the installation's default
  // would be a shorter default, so the default stays the net that fires first.
  for (const [requested, ceilingMs, expected] of [
    [30, 3_600_000, 30],
    [3000, 3_600_000, 3000, "a long request under the ceiling is honoured"],
    [7200, 3_600_000, 3600, "two hours is clamped to the ceiling"],
    [7200, 0, 7200, "ceiling 0 removes the clamp"],
  ]) {
    const seen = {};
    const pendings = [];
    const operations = createProjectCommandBashOperations({
      baseEnvironment: HOST_ENVIRONMENT,
      defaultTimeoutMs: 25 * 60_000,
      ceilingMs,
      localOperations: recordingOperations(seen, pendings),
    });
    void operations.exec("npm run test:e2e", "/project", { onData() {}, timeout: requested });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(seen.timeout, expected, `${requested}s at a ${ceilingMs}ms ceiling — ${expected}`);
    releaseAll(pendings);
  }
});

test("with the default disabled the command runs unbounded, as pi runs it", async () => {
  const seen = {};
  const pendings = [];
  const operations = createProjectCommandBashOperations({
    baseEnvironment: HOST_ENVIRONMENT,
    defaultTimeoutMs: 0,
    localOperations: recordingOperations(seen, pendings),
  });
  void operations.exec("watch-mode", "/project", { onData() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.timeout, undefined, "no timeout is handed down, and no grace timer is armed");
  releaseAll(pendings);
});

test("a command that outlives the default ends with pi's own timeout message, naming the default", async () => {
  const operations = createProjectCommandBashOperations({
    abortSettleGraceMs: 10,
    baseEnvironment: HOST_ENVIRONMENT,
    defaultTimeoutMs: 1_000,
    // The spawn ignores the timeout it was given (what an escaped descendant looks like):
    // the promise-side bound is what releases the tool call, and then Stop and steering.
    localOperations: { exec: () => new Promise(() => {}) },
  });

  await assert.rejects(
    operations.exec("node e2e/never-exits.mjs", "/project", { onData() {} }),
    { message: "timeout:1" },
    "the message is pi's own form, so the tool reports Command timed out after 1 seconds",
  );
});

test("the registered bash tool states the default in the schema the model reads", async () => {
  const seen = {};
  const extension = createProjectCommandBashExtension({
    cwd: process.cwd(),
    settings: { getShellCommandPrefix: () => undefined, getShellPath: () => undefined },
    defaultTimeoutMs: 25 * 60_000,
  });
  let registered = null;
  extension.factory({
    registerTool(definition) {
      registered = definition;
      seen.parameters = definition.parameters;
      seen.description = definition.description;
    },
  });

  assert.ok(registered, "the extension registers the shell tool");
  assert.match(seen.parameters.properties.timeout.description, /1500 seconds/);
  assert.match(seen.description, /stopped after 1500 seconds/);
  assert.equal(registered.defaultActive, false, "it still stands in for pi's built-in bash, active only when named");
});
