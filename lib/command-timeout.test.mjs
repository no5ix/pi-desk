import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  COMMAND_TIMEOUT_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  COMMAND_CEILING_MS,
  DEFAULT_COMMAND_CEILING_MS,
  SHELL_TOOL_NAMES,
  commandTimeoutDescriptionSuffix,
  commandTimeoutParameterDescription,
  commandTimeoutParametersSchema,
  commandTimeoutSeconds,
  resolveCommandCeilingMs,
  resolveCommandTimeoutMs,
  resolveEffectiveTimeoutSeconds,
  shellCommandTimeoutSeconds,
  shellToolCallHasBound,
} = await jiti.import("./command-timeout.ts");

test("the default is minutes of honest build time, not hours of a hang", () => {
  assert.equal(DEFAULT_COMMAND_TIMEOUT_MS, 30 * 60_000);
  assert.equal(COMMAND_TIMEOUT_MS, DEFAULT_COMMAND_TIMEOUT_MS, "the resolved default follows the constant unless the environment says otherwise");
  // Far past the 7849-second command that held one real session for 2h11m.
  assert.ok(DEFAULT_COMMAND_TIMEOUT_MS < 7_849_000);
});

test("the environment sets, disables, or leaves the default alone", () => {
  assert.equal(resolveCommandTimeoutMs(undefined), DEFAULT_COMMAND_TIMEOUT_MS);
  assert.equal(resolveCommandTimeoutMs(""), DEFAULT_COMMAND_TIMEOUT_MS);
  assert.equal(resolveCommandTimeoutMs("0"), 0, "0 is pi's own no-default-timeout behaviour");
  assert.equal(resolveCommandTimeoutMs("45000"), 45_000);
  assert.equal(resolveCommandTimeoutMs("abc"), DEFAULT_COMMAND_TIMEOUT_MS);
  assert.equal(resolveCommandTimeoutMs("-1"), DEFAULT_COMMAND_TIMEOUT_MS);
  assert.equal(resolveCommandTimeoutMs("99999999999999"), DEFAULT_COMMAND_TIMEOUT_MS);
});

test("the timeout the command runs with: the model's number when it gave one", () => {
  assert.equal(resolveEffectiveTimeoutSeconds(900, 1_800_000), 900, "a longer request is honoured — a test suite gets its hour");
  assert.equal(resolveEffectiveTimeoutSeconds(30, 1_800_000), 30, "a shorter one too: the model decides");
  assert.equal(resolveEffectiveTimeoutSeconds(undefined, 1_800_000), 1_800, "none: the installation's bound, in seconds");
  assert.equal(resolveEffectiveTimeoutSeconds(0, 1_800_000), 1_800, "pi rejects 0, so it is not a request for no timeout");
  assert.equal(resolveEffectiveTimeoutSeconds("60", 1_800_000), 1_800, "a string is not a number pi accepts");
  assert.equal(resolveEffectiveTimeoutSeconds(Number.NaN, 1_800_000), 1_800);
  assert.equal(resolveEffectiveTimeoutSeconds(undefined, 0), undefined, "the default disabled: no timeout at all");
});

test("no command runs past the ceiling, whatever the model asked for", () => {
  assert.equal(DEFAULT_COMMAND_CEILING_MS, 60 * 60_000);
  assert.equal(COMMAND_CEILING_MS, DEFAULT_COMMAND_CEILING_MS);
  // pi's own schema caps `timeout` at Node's timer limit: 2,147,483 seconds, about 24.8
  // days. A model can book that much of a run in one argument, and this is the layer that
  // takes it back — the day-long request a probe never needs.
  assert.equal(resolveEffectiveTimeoutSeconds(86_400, 1_800_000, 3_600_000), 3_600, "a day is clamped to the ceiling");
  assert.equal(resolveEffectiveTimeoutSeconds(86_400, 7_200_000, 3_600_000), 3_600, "a default over the ceiling is clamped too");
  assert.equal(resolveEffectiveTimeoutSeconds(900, 1_800_000, 3_600_000), 900, "a request under it is untouched");
  assert.equal(resolveEffectiveTimeoutSeconds(86_400, 1_800_000, 0), 86_400, "ceiling 0 removes the ceiling");
  assert.equal(
    resolveEffectiveTimeoutSeconds(undefined, 0, 0),
    undefined,
    "default off and ceiling off is genuinely unbounded — the state the wrapper's unbounded-command watch exists for",
  );
});

test("the ceiling is above the default, so the default is the net that fires first", () => {
  assert.ok(
    DEFAULT_COMMAND_CEILING_MS > DEFAULT_COMMAND_TIMEOUT_MS,
    "a ceiling under the default is a shorter default wearing a disguise",
  );
});

test("the ceiling can be set, disabled, or left alone", () => {
  assert.equal(resolveCommandCeilingMs(undefined), DEFAULT_COMMAND_CEILING_MS);
  assert.equal(resolveCommandCeilingMs(""), DEFAULT_COMMAND_CEILING_MS);
  assert.equal(resolveCommandCeilingMs("0"), 0);
  assert.equal(resolveCommandCeilingMs("120000"), 120_000);
  assert.equal(resolveCommandCeilingMs("abc"), DEFAULT_COMMAND_CEILING_MS);
  assert.equal(resolveCommandCeilingMs("-1"), DEFAULT_COMMAND_CEILING_MS);
});

test("a tool call's arguments answer whether anything will stop the command", () => {
  // The wrapper never sees the tool implementation, and the installation's default is **not
  // observable at this layer**: it is baked into the spawn of the operations pi-desk builds.
  // pi's built-in shell tool ("optional, no default timeout"), a user extension owning the
  // `bash` name, and any replacement impose no default, so only the call's own arguments may
  // be reported as a bound. Crediting the app's default to those tools is what the settling
  // check catches: `PI_WEB_COMMAND_TIMEOUT_MS=5000`, `sleep 60` with no `timeout` — the
  // fork's bash answers in 5 seconds, the built-in hangs, and both were reported bounded.
  assert.ok(SHELL_TOOL_NAMES.has("bash") && SHELL_TOOL_NAMES.has("powershell"));
  assert.equal(shellToolCallHasBound("bash", { command: "make", timeout: 60 }), true);
  assert.equal(shellToolCallHasBound("bash", { command: "sleep 60" }), false,
    "no argument, no bound: the app's default is not this tool's to claim");
  assert.equal(shellToolCallHasBound("bash", { command: "make", timeout: 7200 }), true,
    "the arguments bound it; the operations' ceiling keeps the request finite");
  assert.equal(shellToolCallHasBound("bash", undefined), false, "no arguments at all: nothing here says anything will stop it");
  assert.equal(shellToolCallHasBound("read", { path: "x" }), undefined, "not a shell command: the question is not its");
  // The bound the operations impose is a separate question, answered where the default is known.
  assert.equal(shellCommandTimeoutSeconds({ command: "make" }, 1_800_000, 3_600_000), 1_800, "pi-desk's operations impose the default");
  assert.equal(shellCommandTimeoutSeconds({ command: "make", timeout: 7200 }, 1_800_000, 3_600_000), 3_600);
  assert.equal(shellCommandTimeoutSeconds({ command: "make", timeout: 42 }, 1_800_000, 3_600_000), 42);
  assert.equal(shellCommandTimeoutSeconds(["not", "an", "object"], 1_800_000, 3_600_000), 1_800);
});

test("seconds never round to zero, which pi would reject", () => {
  assert.equal(commandTimeoutSeconds(1_000), 1);
  assert.equal(commandTimeoutSeconds(400), 1, "the floor of one second, not the zero pi throws on");
  assert.equal(commandTimeoutSeconds(0), undefined);
  assert.equal(commandTimeoutSeconds(-5), undefined);
});

test("the model is told the default, because the schema description is the whole contract", () => {
  const description = commandTimeoutParameterDescription(1_800_000);
  assert.match(description, /1800 seconds/);
  assert.match(description, /[Pp]ass a larger value/);
  // pi's own text promised the opposite, and a model that believes it never passes one.
  assert.doesNotMatch(description, /no default timeout/);
  // With the default off the schema says exactly that — and still names the ceiling,
  // because switching the default off does not lift the ceiling: a model that reads only
  // "no default timeout" books a day for a probe.
  assert.match(
    commandTimeoutParameterDescription(0),
    /^Timeout in seconds \(optional, no default timeout\)\. No command runs longer than 3600 seconds\.$/,
    "the default off, the ceiling stated",
  );
  assert.equal(
    commandTimeoutParameterDescription(1_800_000, 0).includes("No command runs longer than"),
    false,
    "ceiling 0: nothing is promised that is not enforced",
  );

  const suffix = commandTimeoutDescriptionSuffix(1_800_000);
  assert.match(suffix, /stopped after 1800 seconds/);
  assert.match(commandTimeoutDescriptionSuffix(0), /Optionally provide a timeout in seconds/);
});

test("the parameters schema keeps pi's shape and states the bound", () => {
  const schema = commandTimeoutParametersSchema(1_800_000);
  assert.equal(schema.type, "object");
  assert.deepEqual(Object.keys(schema.properties), ["command", "timeout"]);
  assert.equal(schema.properties.command.type, "string");
  assert.equal(schema.properties.timeout.type, "number");
  assert.match(schema.properties.timeout.description, /1800 seconds/);
});
