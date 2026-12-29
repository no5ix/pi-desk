import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  getProviderRequestCapturePath,
  createProviderRequestCaptureExtension,
  wrapProviderRequestStreamFunction,
  registerAuxiliarySystemPrompt,
  isAuxiliarySystemPrompt,
} = await jiti.import("./provider-request-capture.ts");
const { readEffectiveSystemPromptSnapshotForBranch } = await jiti.import("./effective-system-prompt.ts");

function withCaptureEnvironment(t, directory) {
  const previousEnabled = process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS;
  const previousDirectory = process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR;
  process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS = "1";
  process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR = directory;
  t.after(() => {
    if (previousEnabled === undefined) delete process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS;
    else process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS = previousEnabled;
    if (previousDirectory === undefined) delete process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR;
    else process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR = previousDirectory;
  });
}

test("captures the exact normalized transcript at the agent-to-provider boundary without auth secrets", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-request-capture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withCaptureEnvironment(t, root);

  const model = { id: "capture-model", provider: "capture-provider", api: "openai-completions", name: "Capture" };
  const context = {
    messages: [
      {
        role: "system",
        content: "Shared instructions Bearer system-secret",
        sections: { project_context: "<project_context>Project A</project_context>" },
        toolsAdded: [{ name: "read", description: "Read files", parameters: { type: "object", properties: {} } }],
        timestamp: 1,
      },
      { role: "user", content: [
        { type: "text", text: "Inspect the project" },
        { type: "image", mimeType: "image/png", data: "base64-image-data" },
        { type: "inline_data", inlineData: { mimeType: "image/png", data: "inline-base64-image" } },
        { type: "text", text: "data:image/png;charset=utf-8;base64,encoded-image-data" },
        { type: "text", text: "attached: data:image/svg+xml,<svg>private-image</svg>" },
        { type: "input_image", mime_type: "image/png", data: "input-image-data" },
        { type: "image_url", image_url: { mimeType: "image/png", data: "nested-image-data" } },
        { type: "text", text: "request https://example.test?api_key=query-secret and Bearer embedded-secret and OPENAI_API_KEY=inline-api-key-secret" },
      ], headers: {
        "x-api-key": "capture-api-key",
        "x-api-token": "capture-api-token",
        client_secret: "capture-client-secret",
        authToken: "capture-auth-token",
        "set-cookie": "capture-cookie",
      }, timestamp: 2 },
    ],
  };
  const original = (receivedModel, receivedContext, options) => {
    assert.equal(receivedModel, model);
    assert.equal(receivedContext, context);
    assert.equal(options.apiKey, "must-not-be-written");
    return "provider-stream";
  };
  const wrapped = wrapProviderRequestStreamFunction(original, {
    sessionId: "capture-session",
    role: "side-chat",
    modelRuntime: {},
  });

  assert.equal(wrapped(model, context, { apiKey: "must-not-be-written" }), "provider-stream");
  const file = getProviderRequestCapturePath("capture-session", root);
  const record = JSON.parse(readFileSync(file, "utf8").trim());

  assert.equal(record.version, 1);
  assert.equal(record.sessionId, "capture-session");
  assert.equal(record.role, "side-chat");
  assert.equal(record.provider, model.provider);
  assert.equal(record.modelId, model.id);
  assert.equal(record.api, model.api);
  assert.equal(record.systemPrompt, getCurrentSystemPrompt(context.messages).replace("Bearer system-secret", "Bearer [REDACTED]"));
  assert.equal(record.systemPromptSha256.length, 64);
  assert.equal(record.messagesSha256.length, 64);
  assert.deepEqual(record.toolNames, ["read"]);
  assert.equal(record.messages.length, 2);
  assert.deepEqual(record.messages[1].content[1].data, { omitted: true, originalLength: 17 });
  assert.deepEqual(record.messages[1].content[2].inlineData.data, { omitted: true, originalLength: 19 });
  assert.equal(record.messages[1].content[3].text, "[IMAGE_DATA_OMITTED length=54]");
  assert.equal(record.messages[1].content[4].text, "[IMAGE_DATA_OMITTED length=53]");
  assert.deepEqual(record.messages[1].content[5].data, { omitted: true, originalLength: 16 });
  assert.deepEqual(record.messages[1].content[6].image_url.data, { omitted: true, originalLength: 17 });
  assert.equal(
    record.messages[1].content[7].text,
    "request https://example.test?api_key=[REDACTED] and Bearer [REDACTED] and OPENAI_API_KEY=[REDACTED]",
  );
  assert.equal(record.messages[1].headers["x-api-key"], "[REDACTED]");
  assert.equal(record.messages[1].headers["x-api-token"], "[REDACTED]");
  assert.equal(record.messages[1].headers.client_secret, "[REDACTED]");
  assert.equal(record.messages[1].headers.authToken, "[REDACTED]");
  assert.equal(record.messages[1].headers["set-cookie"], "[REDACTED]");
  assert.equal(JSON.stringify(record).includes("capture-api-key"), false);
  assert.equal(JSON.stringify(record).includes("capture-api-token"), false);
  assert.equal(JSON.stringify(record).includes("capture-client-secret"), false);
  assert.equal(JSON.stringify(record).includes("capture-auth-token"), false);
  assert.equal(JSON.stringify(record).includes("capture-cookie"), false);
  assert.equal(JSON.stringify(record).includes("inline-api-key-secret"), false);
  assert.equal(JSON.stringify(record).includes("must-not-be-written"), false);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("preserves the SDK onPayload transform while capturing the normalized agent input", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-payload-capture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withCaptureEnvironment(t, root);

  const model = { id: "payload-model", provider: "payload-provider", api: "openai-completions" };
  const context = { messages: [{ role: "system", content: "Provider-facing prompt", timestamp: 1 }] };
  const original = async (_model, _context, options) => {
    const payload = { model: model.id, messages: context.messages };
    return await options.onPayload(payload, model);
  };
  const wrapped = wrapProviderRequestStreamFunction(original, {
    sessionId: "payload-session",
    role: "branch",
  });
  const result = await wrapped(model, context, {
    onPayload: (payload) => ({ ...payload, transformedByHost: true }),
  });

  assert.equal(result.transformedByHost, true);
  const records = readFileSync(getProviderRequestCapturePath("payload-session", root), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.length, 1);
  assert.equal(records[0].stage, "agent-input");
});

test("captures the final provider-specific payload after before_provider_request handlers", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-final-payload-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withCaptureEnvironment(t, root);

  const model = { id: "final-model", provider: "final-provider", api: "openai-completions" };
  const metadata = { sessionId: "final-hook-session", role: "evaluator", modelRuntime: {} };
  let handler;
  const extensionFactory = createProviderRequestCaptureExtension(metadata);
  extensionFactory({
    on(event, callback) {
      assert.equal(event, "before_provider_request");
      handler = callback;
    },
  });
  const payload = {
    model: model.id,
    system: "serialized provider system prompt",
    messages: [
      { role: "system", content: "serialized provider system prompt" },
      { role: "user", content: "Inspect this branch" },
    ],
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
  };
  const result = await handler(
    { type: "before_provider_request", payload },
    { model, getSystemPrompt: () => "effective prompt from the session context" },
  );
  assert.equal(result, undefined, "capture must observe but never modify the provider request");

  const records = readFileSync(getProviderRequestCapturePath("final-hook-session", root), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  const record = records.at(-1);
  assert.equal(record.stage, "provider-payload");
  assert.equal(record.systemPrompt, payload.system);
  assert.deepEqual(record.toolNames, ["read"]);
  assert.deepEqual(record.providerPayload, payload);
  assert.equal(record.providerPayloadSha256.length, 64);
});

test("provider-serialized system instructions override stale structured transcript sections", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-system-override-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withCaptureEnvironment(t, root);

  const metadata = { sessionId: "provider-system-override-session", role: "evaluator" };
  const model = { id: "override-model", provider: "override-provider", api: "openai-completions" };
  let handler;
  createProviderRequestCaptureExtension(metadata)({
    on(_event, callback) { handler = callback; },
  });
  const payload = {
    system: "EXACT-PROVIDER-OVERRIDE",
    messages: [{
      role: "system",
      content: "original transcript prompt",
      sections: { project_context: "stale structured project context" },
    }],
  };
  await handler(
    { type: "before_provider_request", payload },
    { model, getSystemPrompt: () => "fallback prompt" },
  );

  const record = JSON.parse(readFileSync(getProviderRequestCapturePath(metadata.sessionId, root), "utf8").trim());
  assert.equal(record.systemPrompt, "EXACT-PROVIDER-OVERRIDE");
});

test("extracts provider system prompts serialized as arrays of text blocks", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-system-array-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withCaptureEnvironment(t, root);

  const model = { id: "array-model", provider: "array-provider", api: "anthropic-messages" };
  const metadata = { sessionId: "array-system-session", role: "branch" };
  let handler;
  createProviderRequestCaptureExtension(metadata)({
    on(event, callback) {
      assert.equal(event, "before_provider_request");
      handler = callback;
    },
  });
  const payload = {
    system: [
      { type: "text", text: "shared system section" },
      { type: "text", text: "project-specific system section" },
    ],
    messages: [{ role: "user", content: "Inspect this project" }],
  };
  await handler(
    { type: "before_provider_request", payload },
    { model, getSystemPrompt: () => "fallback prompt that must not replace serialized content" },
  );
  const record = JSON.parse(readFileSync(getProviderRequestCapturePath(metadata.sessionId, root), "utf8").trim());
  assert.equal(record.systemPrompt, "shared system sectionproject-specific system section");
});

test("extracts provider system prompts containing mixed string and text-block chunks", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-system-mixed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withCaptureEnvironment(t, root);

  const metadata = { sessionId: "mixed-system-session", role: "branch" };
  let handler;
  createProviderRequestCaptureExtension(metadata)({
    on(_event, callback) { handler = callback; },
  });
  await handler(
    {
      type: "before_provider_request",
      payload: {
        system: ["first ", { type: "text", text: "second " }, "third"],
        messages: [{ role: "user", content: "inspect" }],
      },
    },
    {
      model: { id: "mixed-model", provider: "mixed-provider", api: "anthropic-messages" },
      getSystemPrompt: () => "fallback prompt",
    },
  );
  const record = JSON.parse(readFileSync(getProviderRequestCapturePath(metadata.sessionId, root), "utf8").trim());
  assert.equal(record.systemPrompt, "first second third");
});


test("combines every serialized system and developer instruction in provider order", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-multiple-instructions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withCaptureEnvironment(t, root);

  const metadata = { sessionId: "multiple-instructions-session", role: "branch" };
  let handler;
  createProviderRequestCaptureExtension(metadata)({
    on(_event, callback) { handler = callback; },
  });
  await handler(
    {
      type: "before_provider_request",
      payload: {
        messages: [
          { role: "system", content: "base system instruction" },
          { role: "developer", content: [{ type: "text", text: "additional developer instruction" }] },
          { role: "system", content: "provider-added system instruction" },
          { role: "user", content: "inspect" },
        ],
      },
    },
    {
      model: { id: "multi-model", provider: "multi-provider", api: "openai-responses" },
      getSystemPrompt: () => "fallback prompt",
    },
  );

  const record = JSON.parse(readFileSync(getProviderRequestCapturePath(metadata.sessionId, root), "utf8").trim());
  assert.equal(
    record.systemPrompt,
    "base system instruction\n\nadditional developer instruction\n\nprovider-added system instruction",
  );
});

test("effective prompt snapshot persistence is deduplicated per session and refreshes on change", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-snapshot-dedupe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withCaptureEnvironment(t, join(root, "captures"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  const metadata = { sessionId: "snapshot-dedupe-session", role: "branch", cwd: "/project" };
  const model = { id: "snapshot-model", provider: "snapshot-provider", api: "openai-completions" };
  let handler;
  createProviderRequestCaptureExtension(metadata)({
    on(_event, callback) { handler = callback; },
  });

  const send = async (prompt) => handler(
    {
      type: "before_provider_request",
      payload: { system: prompt, messages: [{ role: "user", content: "inspect" }] },
    },
    { model, getSystemPrompt: () => prompt },
  );

  await send("stable provider-facing prompt");
  const firstHash = createHash("sha256").update("stable provider-facing prompt").digest("hex");
  assert.equal(metadata.lastSnapshotSha256, firstHash);

  // The same prompt must not return to synchronous snapshot-file validation on later requests.
  const cachedHash = metadata.lastSnapshotSha256;
  await send("stable provider-facing prompt");
  assert.equal(metadata.lastSnapshotSha256, cachedHash);

  await send("updated provider-facing prompt");
  assert.equal(
    metadata.lastSnapshotSha256,
    createHash("sha256").update("updated provider-facing prompt").digest("hex"),
  );
});


test("unchanged provider prompts are indexed for each new branch anchor", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-branch-anchor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withCaptureEnvironment(t, join(root, "captures"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  let anchor = "user-turn-one";
  const metadata = {
    sessionId: "branch-anchor-session",
    role: "branch",
    cwd: "/project",
    getBranchAnchorId: () => anchor,
  };
  let handler;
  createProviderRequestCaptureExtension(metadata)({
    on(_event, callback) { handler = callback; },
  });
  const send = () => handler(
    {
      type: "before_provider_request",
      payload: { system: "same provider prompt", messages: [{ role: "user", content: "inspect" }] },
    },
    {
      model: { id: "anchor-model", provider: "anchor-provider", api: "openai-completions" },
      getSystemPrompt: () => "fallback",
    },
  );

  await send();
  anchor = "user-turn-two";
  await send();
  assert.equal(
    readEffectiveSystemPromptSnapshotForBranch("branch-anchor-session", [{ id: "user-turn-one" }])?.systemPrompt,
    "same provider prompt",
  );
  assert.equal(
    readEffectiveSystemPromptSnapshotForBranch("branch-anchor-session", [{ id: "user-turn-two" }])?.systemPrompt,
    "same provider prompt",
  );
});

test("a registered auxiliary prompt is captured at no stage and never becomes the session snapshot", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-auxiliary-capture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const captureDir = join(root, "captures");
  withCaptureEnvironment(t, captureDir);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  // The automatic title rides the session agent's stream function for transport and auth;
  // capture must skip it at both stages and never let its prompt land in the effective-prompt
  // store that Side Chat pinning and Evaluator inheritance read.
  const auxiliaryPrompt = "You name chat sessions from a transcript. Reply with the title only.";
  registerAuxiliarySystemPrompt(auxiliaryPrompt);
  assert.equal(isAuxiliarySystemPrompt(auxiliaryPrompt), true);
  const metadata = { sessionId: "auxiliary-capture-session", role: "branch", cwd: "/project" };
  const model = { id: "auxiliary-model", provider: "auxiliary-provider", api: "openai-completions" };

  // Agent-input stage: the wrapped stream function must pass the auxiliary call through untouched.
  const served = [];
  const wrapped = wrapProviderRequestStreamFunction(
    async (m, c, o) => { served.push([m, c, o]); return "stream"; },
    metadata,
  );
  await wrapped(model, {
    messages: [
      { role: "system", content: auxiliaryPrompt, timestamp: 1 },
      { role: "user", content: "transcript", timestamp: 2 },
    ],
  }, {});
  assert.equal(served.length, 1, "the auxiliary request must reach the provider untouched");
  assert.equal(metadata.captureState?.requestIndex ?? 0, 0, "an auxiliary request consumes no capture index");

  // Provider-payload stage: the SDK dispatches before_provider_request for the same call.
  let handler;
  createProviderRequestCaptureExtension(metadata)({
    on(_event, callback) { handler = callback; },
  });
  await handler(
    { type: "before_provider_request", payload: { system: auxiliaryPrompt, messages: [{ role: "user", content: "transcript" }] } },
    { model, getSystemPrompt: () => auxiliaryPrompt },
  );
  const capturePath = getProviderRequestCapturePath(metadata.sessionId, captureDir);
  assert.ok(!existsSync(capturePath), "an auxiliary request leaves no capture record behind");
  assert.equal(metadata.lastSnapshotSha256, undefined, "the auxiliary prompt never becomes the session snapshot");

  // The agent loop's own request right after is captured and persisted normally.
  await handler(
    { type: "before_provider_request", payload: { system: "the agent real prompt", messages: [{ role: "user", content: "inspect" }] } },
    { model, getSystemPrompt: () => "the agent real prompt" },
  );
  assert.equal(metadata.lastSnapshotSha256, createHash("sha256").update("the agent real prompt").digest("hex"));
  const records = readFileSync(capturePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.length, 1);
  assert.equal(records[0].stage, "provider-payload");
  assert.equal(records[0].systemPrompt, "the agent real prompt");
});
test("capture is disabled by default and leaves no transcript file behind", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-provider-request-no-capture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previousEnabled = process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS;
  const previousDirectory = process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR;
  delete process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS;
  process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR = root;
  t.after(() => {
    if (previousEnabled === undefined) delete process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS;
    else process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS = previousEnabled;
    if (previousDirectory === undefined) delete process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR;
    else process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR = previousDirectory;
  });

  const wrapped = wrapProviderRequestStreamFunction(() => "ok", {
    sessionId: "private-session",
    role: "branch",
  });
  assert.equal(wrapped(
    { id: "m", provider: "p", api: "a" },
    { messages: [{ role: "user", content: "private prompt" }] },
  ), "ok");
  assert.throws(() => readFileSync(getProviderRequestCapturePath("private-session", root), "utf8"), { code: "ENOENT" });
});
