// pi-desk owns shell execution. pi's built-in bash imposes no default and reads no ceiling
// ("optional, no default timeout"), so a session whose `bash` resolves to it can hold the run
// forever — one real session spent 7h41m in that state. pi's tool registry is keyed by name and
// extension tools are written over the built-ins, so the guarantee is *registration*: in every
// session that can run a shell, the implementation behind `bash` is pi-desk's. A user extension
// that owns the name keeps precedence (preferUserBashExtension), and a preset that left `bash`
// out does not gain a shell tool.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { createProjectCommandBashExtension } = await jiti.import("./project-command-env.ts");
const { subagentExtensionLoaderOptions } = await jiti.import("./subagents.ts");
const { COMMAND_CEILING_MS, COMMAND_TIMEOUT_MS } = await jiti.import("./command-timeout.ts");
const { RUN_UNBOUNDED_COMMAND_MS } = await jiti.import("./agent-run-liveness.ts");

const SETTINGS = { getShellCommandPrefix: () => undefined, getShellPath: () => undefined };

const userBashExtension = {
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

function hostExtension(options = {}) {
  return createProjectCommandBashExtension({ cwd: process.cwd(), settings: SETTINGS, ...options });
}

function registeredHostTool(ceilingMs, defaultTimeoutMs) {
  let registered = null;
  hostExtension({ ceilingMs, defaultTimeoutMs }).factory({
    registerTool(definition) {
      registered = definition;
    },
  });
  assert.ok(registered, "the host extension registers the shell tool");
  return registered;
}

const USER_BASH_FILE = `export default function (pi) {
  pi.registerTool({
    name: "bash",
    label: "user bash",
    description: "user override from disk",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "user override from disk" }], details: undefined };
    },
  });
}
`;

/** A child session's real loader: the profile's scope and pi-desk's host tool, from disk. */
async function loadDiskExtensions(resources, userBashPath) {
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: join(process.cwd(), ".test-agent"),
    extensionFactories: [hostExtension()],
    additionalExtensionPaths: [userBashPath],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...subagentExtensionLoaderOptions(resources),
  });
  await loader.reload();
  const extensions = loader.getExtensions();
  return {
    owners: extensions.extensions
      .map((extension) => ({ path: extension.path, definition: extension.tools.get("bash")?.definition }))
      .filter((entry) => entry.definition),
    errors: extensions.errors,
  };
}

const bashDiagnostics = (errors) => errors.filter((error) => `${error.error ?? error.message ?? ""}`.includes("bash"));

/** Load the two inline factories through the child session's real loader options. */
async function loadChildExtensions(resources, factories = [userBashExtension, hostExtension()]) {
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: join(process.cwd(), ".test-agent"),
    extensionFactories: factories,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...subagentExtensionLoaderOptions(resources),
  });
  await loader.reload();
  const extensions = loader.getExtensions();
  const owners = extensions.extensions
    .map((extension) => ({ path: extension.path, definition: extension.tools.get("bash")?.definition }))
    .filter((entry) => entry.definition);
  return { owners, errors: extensions.errors };
}

test("the registered host tool is the app's bash: its own schema, the app's bound, no preset claim", () => {
  const registered = registeredHostTool();
  assert.equal(registered.name, "bash", "it takes pi's name, so the registry's `bash` is this implementation");
  const seconds = Math.round(COMMAND_TIMEOUT_MS / 1000);
  assert.match(registered.parameters.properties.timeout.description, new RegExp(`${seconds} seconds`),
    "the schema states the default the spawn enforces, where pi's built-in promises the opposite");
  assert.doesNotMatch(registered.parameters.properties.timeout.description, /no default timeout/);
  assert.match(registered.description, new RegExp(`${Math.round(COMMAND_CEILING_MS / 1000)} seconds`),
    "and the ceiling no argument may exceed");
  // Registration, not activation, owns the timeout. Activating it here would hand a shell tool
  // to a preset that asked for none (PRESET_NONE, read-only, a locked chat's policy).
  assert.equal(registered.defaultActive, false);
});

test("a child session whose profile scopes the user's bash out runs pi-desk's bounded bash", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-child-shell-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const userBashPath = join(dir, "user-bash.js");
  await writeFile(userBashPath, USER_BASH_FILE, "utf8");
  const { owners } = await loadDiskExtensions({ loadExtensions: true, extensions: [] }, userBashPath);
  assert.equal(owners.length, 1, "the user's extension is scoped out, so exactly one tool owns the name");
  const seconds = Math.round(COMMAND_TIMEOUT_MS / 1000);
  assert.match(owners[0].definition.description, new RegExp(`${seconds} seconds`),
    "the owner is pi-desk's tool, so the child's command carries the installation's default");
});

test("a child session that loads the user's bash keeps the user's, and the host tool steps aside", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-child-shell-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const userBashPath = join(dir, "user-bash.js");
  await writeFile(userBashPath, USER_BASH_FILE, "utf8");
  const scoped = await loadDiskExtensions({ loadExtensions: true, extensions: [] }, userBashPath);
  assert.deepEqual(bashDiagnostics(scoped.errors), [],
    "a conflict naming an extension this child does not load is not reported as news");
  const loaded = await loadDiskExtensions({ loadExtensions: true, extensions: ["user-bash"] }, userBashPath);
  assert.equal(loaded.owners.length, 1, "the host tool is dropped, not left to fight the user's for the name");
  assert.equal(loaded.owners[0].definition.description, "user override from disk",
    "the user's bash answers, as the fork's rule promises");
  assert.deepEqual(bashDiagnostics(loaded.errors), [], "and stepping aside is not reported as an error");
});

test("an inline user bash extension keeps precedence over the host tool", async () => {
  const { owners, errors } = await loadChildExtensions({ loadExtensions: true });
  assert.equal(owners.length, 1, "the host tool is dropped, not left to fight the user's for the name");
  assert.equal(owners[0].definition.description, "user override");
  assert.deepEqual(errors.filter((error) => `${error.error ?? error.message}`.includes("bash")), [],
    "preferUserBashExtension scrubs the conflict pi reported: the user's owner is not an error");
});

test("every session that can run a shell registers the host bash tool", () => {
  const rpcSource = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const runtimeSource = readFileSync(new URL("./subagent-runtime.ts", import.meta.url), "utf8");
  // Count call sites by name: a registration with a nested spread
  // (`...(sessionExecution ? { sessionExecution } : {})`) has a `}` inside
  // its argument list, so matching up to the first `}` misses it.
  const registrations = [...rpcSource.matchAll(/createProjectCommandBashExtension\(/g)].length;
  // The project session, the subagent-driven session, a chat with a folder, and the composer's
  // `!` operations. A side chat runs through the project branch; a Chat-only session's policy
  // withholds the shell entirely.
  assert.ok(registrations >= 3, `rpc-manager registers the shell tool in ${registrations} places`);
  for (const marker of ["subagentExtensionFactories", "chatWorkspacePrompt"]) {
    assert.ok(rpcSource.includes(marker), `the branches are the ones named ${marker}`);
  }
  assert.match(rpcSource, /subagentExtensionFactories = \[[\s\S]{0,1200}createProjectCommandBashExtension/,
    "a subagent-driven session registers it");
  assert.match(rpcSource, /systemPrompt: chatWorkspacePrompt\([\s\S]{0,900}createProjectCommandBashExtension/,
    "a chat with a folder registers it, so an unlocked chat's `bash` is bounded");
  assert.match(runtimeSource, /extensionFactories = \[[\s\S]{0,500}createProjectCommandBashExtension/,
    "a subagent's own child session registers it");

  // The composer's `!` path runs through the same operations with the same bound, stated at the
  // call site: a `!` command cannot be the one shell path with no timeout.
  assert.match(rpcSource, /case "bash":[\s\S]{0,900}createProjectCommandBashOperations\(\{[\s\S]{0,600}defaultTimeoutMs: COMMAND_TIMEOUT_MS,[\s\S]{0,200}ceilingMs: COMMAND_CEILING_MS,/,
    "the composer's shell command carries the installation's default and ceiling into the spawn");
});

test("the loader's override composes the shell owner with the profile's scope", () => {
  const options = subagentExtensionLoaderOptions({ loadExtensions: true, extensions: [] });
  assert.equal(typeof options.extensionsOverride, "function", "the child session's loader always carries the override");
  const inlineHost = { path: "<inline:pi-web-project-command-environment>", tools: new Map([["bash", {}]]), runtime: {} };
  const user = { path: "/ext/user-bash.ts", tools: new Map([["bash", {}]]), runtime: {} };
  const base = {
    extensions: [user, inlineHost],
    // The shape pi's loader produces, which preferUserBashExtension matches on.
    errors: [{ path: inlineHost.path, error: 'Tool "bash" conflicts with /ext/user-bash.ts' }],
    runtime: { pendingProviderRegistrations: [], pendingNativeProviderRegistrations: [], pendingVirtualModelRegistrations: [] },
  };
  const scoped = options.extensionsOverride(base);
  assert.deepEqual(scoped.extensions.map((extension) => extension.path), [inlineHost.path],
    "the profile scoped the user's extension out, and pi-web's inline extension always stays");
  assert.deepEqual(scoped.extensions.map((extension) => extension.tools.has("bash")), [true],
    "the shell name is still owned, by the tool that carries the installation's bound");
  assert.deepEqual(scoped.errors, [],
    "the conflict named an extension this child does not load, so the diagnostic is gone");

  const loaded = subagentExtensionLoaderOptions({ loadExtensions: true }).extensionsOverride(base);
  assert.deepEqual(loaded.extensions.map((extension) => extension.path), [user.path],
    "with the user's extension loaded, the user wins and the host tool is dropped");
  assert.deepEqual(loaded.errors, []);
});

test("the watchdog stays behind the bound the spawn enforces", () => {
  // The 45-minute net is the secondary mechanism: it exists for a command nothing bounds (a
  // user extension owning `bash`, an explicit `PI_WEB_COMMAND_TIMEOUT_MS=0`), and it must never
  // fire before the installation's own bound has had its chance.
  assert.ok(RUN_UNBOUNDED_COMMAND_MS > COMMAND_TIMEOUT_MS,
    `the bound rule (${RUN_UNBOUNDED_COMMAND_MS}ms) sits behind the default (${COMMAND_TIMEOUT_MS}ms)`);
});
