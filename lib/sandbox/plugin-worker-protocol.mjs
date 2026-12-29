// Wire contract for the per-session extension worker. The worker shares the
// session executor's Seatbelt process boundary; this protocol never accepts a
// sandbox profile, session id, arbitrary command, or filesystem operation.
export const PLUGIN_WORKER_OPS = Object.freeze(["plugins.init", "plugins.call", "plugins.event", "plugins.bus", "plugins.settings", "plugins.shutdown"]);
export const PLUGIN_WORKER_MAX_PATHS = 256;
export const PLUGIN_WORKER_MAX_NAME = 160;
export const PLUGIN_WORKER_MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const PLUGIN_WORKER_EVENTS = Object.freeze([
  "project_trust", "session_start", "session_info_changed", "session_before_switch",
  "session_before_fork", "session_before_compact", "session_compact", "session_compact_failed",
  "session_shutdown", "session_before_tree", "session_tree", "mcp_servers_change",
  "cache_warming_decision", "agent_start", "agent_end", "agent_before_settle", "agent_settled", "turn_start",
  "turn_end", "before_agent_start", "input", "context", "context_with_system",
  "tool_call", "tool_result", "tool_execution_start", "tool_execution_update",
  "tool_execution_end", "message_start", "message_update", "message_end",
  "model_select", "thinking_level_select", "before_provider_request", "before_provider_headers",
  "after_provider_response", "provider_stream_event", "ui_prompt_start", "ui_prompt_end",
  "user_bash", "resources_discover",
]);

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const safeName = (value) => typeof value === "string" && value.length > 0
  && value.length <= PLUGIN_WORKER_MAX_NAME && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
export const PLUGIN_SUBSCRIPTION_EVENT = "__piDeskPluginSubscription";
export const PLUGIN_SUBSCRIPTION_SCHEMA = "pi-desk.plugin-subscription.v1";

export function validatePluginSubscriptionFrame(frame) {
  if (!isRecord(frame) || frame.event !== PLUGIN_SUBSCRIPTION_EVENT || !isRecord(frame.payload)) {
    return { ok: false, error: "invalid plugin subscription frame" };
  }
  const payload = frame.payload;
  if (payload.schema_version !== PLUGIN_SUBSCRIPTION_SCHEMA || !safeName(payload.channel)
    || typeof payload.sourcePath !== "string" || !payload.sourcePath.startsWith("/")
    || payload.sourcePath.includes("\0") || payload.sourcePath.length > 4096
    || typeof payload.hostOwned !== "boolean" || typeof payload.removed !== "boolean") {
    return { ok: false, error: "invalid plugin subscription payload" };
  }
  return { ok: true };
}

const safeShortcut = (value) => typeof value === "string" && value.length > 0
  && value.length <= PLUGIN_WORKER_MAX_NAME && /^[A-Za-z0-9][A-Za-z0-9+_.:-]*$/.test(value);

export function validatePluginWorkerRequest(message) {
  if (!isRecord(message)) return { ok: false, error: "invalid plugin-worker frame" };
  if (typeof message.id !== "string" || !message.id || message.id.length > 128) {
    return { ok: false, error: "plugin-worker request id must be a short string" };
  }
  if (message.op === "plugins.init") {
    if (!Array.isArray(message.paths) || message.paths.length > PLUGIN_WORKER_MAX_PATHS
      || message.paths.some((path) => typeof path !== "string" || !path.startsWith("/")
        || path.includes("\0") || path.length > 4096)) {
      return { ok: false, error: "invalid plugin extension paths" };
    }
    if (typeof message.cwd !== "string" || !message.cwd.startsWith("/") || message.cwd.includes("\0")
      || typeof message.projectTrusted !== "boolean"
      || message.cwd.length > 4096
      || (message.activeTools !== undefined && (!Array.isArray(message.activeTools) || message.activeTools.length > 512 || message.activeTools.some((name) => typeof name !== "string" || name.length > 160)))
      || (message.toolNames !== undefined && (!Array.isArray(message.toolNames) || message.toolNames.length > 512 || message.toolNames.some((name) => typeof name !== "string" || name.length > 160)))
      || (message.commandNames !== undefined && (!Array.isArray(message.commandNames) || message.commandNames.length > 512 || message.commandNames.some((name) => typeof name !== "string" || name.length > 160)))
      || !Array.isArray(message.allowedRoots) || message.allowedRoots.length > 512
      || message.allowedRoots.some((root) => typeof root !== "string" || !root.startsWith("/") || root.length > 4096 || root.includes("\0"))) {
      return { ok: false, error: "invalid plugin-worker cwd" };
    }
    return { ok: true };
  }
  if (message.op === "plugins.call") {
    const validName = message.kind === "shortcut" ? safeShortcut(message.tool) : safeName(message.tool);
    if (!validName || !isRecord(message.args)
      || (message.context !== undefined && !isRecord(message.context))
      || (message.kind !== undefined && message.kind !== "tool" && message.kind !== "command" && message.kind !== "shortcut" && message.kind !== "autocomplete" && message.kind !== "customUi")
      || (message.toolCallId !== undefined && (typeof message.toolCallId !== "string" || message.toolCallId.length > 128))) {
      return { ok: false, error: "invalid plugin tool call" };
    }
    let bytes;
    try { bytes = Buffer.byteLength(JSON.stringify({ args: message.args, context: message.context ?? {} })); } catch { return { ok: false, error: "plugin tool arguments are not serializable" }; }
    if (bytes > PLUGIN_WORKER_MAX_FRAME_BYTES / 2) return { ok: false, error: "plugin tool arguments and context are too large" };
    return { ok: true };
  }
  if (message.op === "plugins.event") {
    if (typeof message.event !== "string" || !PLUGIN_WORKER_EVENTS.includes(message.event)
      || !isRecord(message.payload) || (message.context !== undefined && !isRecord(message.context))) {
      return { ok: false, error: "invalid plugin event" };
    }
    try {
      if (Buffer.byteLength(JSON.stringify({ payload: message.payload, context: message.context ?? {} })) > PLUGIN_WORKER_MAX_FRAME_BYTES / 2) {
        return { ok: false, error: "plugin event payload and context are too large" };
      }
    } catch { return { ok: false, error: "plugin event payload is not serializable" }; }
    return { ok: true };
  }
  if (message.op === "plugins.bus") {
    if (typeof message.event !== "string" || !safeName(message.event)
      || (message.context !== undefined && !isRecord(message.context))) {
      return { ok: false, error: "invalid plugin bus event" };
    }
    try {
      if (Buffer.byteLength(JSON.stringify({ payload: message.payload, context: message.context ?? {} })) > PLUGIN_WORKER_MAX_FRAME_BYTES / 2) {
        return { ok: false, error: "plugin bus payload and context are too large" };
      }
    } catch { return { ok: false, error: "plugin bus payload is not serializable" }; }
    return { ok: true };
  }
  if (message.op === "plugins.settings") {
    if (!isRecord(message.settings)) return { ok: false, error: "invalid plugin settings snapshot" };
    try {
      if (Buffer.byteLength(JSON.stringify(message.settings)) > PLUGIN_WORKER_MAX_FRAME_BYTES / 2) {
        return { ok: false, error: "plugin settings snapshot is too large" };
      }
    } catch { return { ok: false, error: "plugin settings snapshot is not serializable" }; }
    return { ok: true };
  }
  if (message.op === "plugins.shutdown") return { ok: true };
  return { ok: false, error: "unsupported plugin-worker operation" };
}

export function serializePluginTool(registeredTool, sourceInfo) {
  const definition = registeredTool?.definition;
  if (!definition || !safeName(definition.name) || typeof definition.description !== "string"
    || !definition.parameters || typeof definition.parameters !== "object") {
    throw new Error("plugin registered an invalid tool definition");
  }
  const serialized = {
    name: definition.name,
    label: typeof definition.label === "string" ? definition.label : definition.name,
    description: definition.description,
    parameters: definition.parameters,
    ...(definition.promptSnippet ? { promptSnippet: definition.promptSnippet } : {}),
    ...(Array.isArray(definition.promptGuidelines) ? { promptGuidelines: definition.promptGuidelines } : {}),
    ...(definition.exposure ? { exposure: definition.exposure } : {}),
    ...(definition.namespace ? { namespace: definition.namespace } : {}),
    ...(definition.annotations ? { annotations: definition.annotations } : {}),
    ...(definition.defaultActive !== undefined ? { defaultActive: definition.defaultActive } : {}),
    sourceInfo: {
      path: String(sourceInfo?.path ?? ""),
      source: String(sourceInfo?.source ?? ""),
      scope: sourceInfo?.scope === "project" ? "project" : "user",
      origin: sourceInfo?.origin === "package" ? "package" : "top-level",
      ...(typeof sourceInfo?.baseDir === "string" ? { baseDir: sourceInfo.baseDir } : {}),
    },
  };
  // Ensure schemas and metadata cross the IPC boundary as plain JSON.
  return JSON.parse(JSON.stringify(serialized));
}
