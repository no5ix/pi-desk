const MAX_REASON_CHARS = 2_000;

const DEFAULT_SENTINEL_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Read a positive millisecond timeout without allowing Node's timer overflow behavior. */
export function resolveSentinelTimeoutMs(value, fallback = DEFAULT_SENTINEL_TIMEOUT_MS) {
  const safeFallback = Number.isSafeInteger(fallback) && fallback > 0 && fallback <= MAX_TIMER_DELAY_MS
    ? fallback
    : DEFAULT_SENTINEL_TIMEOUT_MS;
  if (typeof value !== "string" || value.trim() === "") return safeFallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_TIMER_DELAY_MS
    ? parsed
    : safeFallback;
}

function hasDuplicateTopLevelKeys(source) {
  const keys = new Set();
  let depth = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '"') {
      // Skip a complete JSON string, respecting escaped quotes and backslashes.
      let end = -1;
      for (let cursor = index + 1; cursor < source.length; cursor += 1) {
        if (source[cursor] === "\\") { cursor += 1; continue; }
        if (source[cursor] === '"') { end = cursor; break; }
      }
      if (end < 0) return false; // JSON.parse below reports malformed strings.
      if (depth === 1) {
        let next = end + 1;
        while (next < source.length && /\s/.test(source[next])) next += 1;
        if (source[next] === ":") {
          try {
            const key = JSON.parse(source.slice(index, end + 1));
            if (keys.has(key)) return true;
            keys.add(key);
          } catch { return false; }
        }
      }
      index = end;
      continue;
    }
    if (character === "{" || character === "[") depth += 1;
    else if (character === "}" || character === "]") depth -= 1;
  }
  return false;
}

export function parseSentinelDecision(text) {
  const source = String(text ?? "").trim();
  if (hasDuplicateTopLevelKeys(source)) {
    return { decision: "deny", reason: "Sentinel returned duplicate JSON keys; execution was denied." };
  }
  let value;
  try {
    // The reviewer contract is a single JSON object, not a JSON fragment
    // extracted from prose, Markdown, or a response containing multiple verdicts.
    value = JSON.parse(source);
  } catch {
    return { decision: "deny", reason: "Sentinel returned an invalid decision; execution was denied." };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some((key) => key !== "decision" && key !== "reason")) {
    return { decision: "deny", reason: "Sentinel returned an invalid decision; execution was denied." };
  }
  if (value.decision !== "approve" && value.decision !== "deny") {
    return { decision: "deny", reason: "Sentinel returned an unknown decision; execution was denied." };
  }
  const reason = typeof value.reason === "string" ? value.reason.trim().slice(0, MAX_REASON_CHARS) : "";
  if (!reason) return { decision: "deny", reason: "Sentinel did not provide a valid reason; execution was denied." };
  return { decision: value.decision, reason };
}

function assistantText(entry) {
  if (entry?.type !== "message" || entry.message?.role !== "assistant") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
}

function withDeadline(promise, deadlineAt, signal) {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) return Promise.reject(new Error("Sentinel decision timed out"));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("Sentinel decision timed out")), remainingMs);
    timer.unref?.();
    const onAbort = () => finish(new Error("Sentinel permission request was cancelled"));
    if (signal?.aborted) {
      finish(new Error("Sentinel permission request was cancelled"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(null, value),
      (error) => finish(error),
    );
  });
}

async function waitForSessionIdle(session, deadlineAt, signal) {
  // The SDK can publish its run-settled notification just before isRunning()
  // flips. Poll briefly after the notification rather than waiting for a
  // second settle event that may never be emitted for this same run.
  while (session.isRunning()) {
    await withDeadline(new Promise((resolve) => setTimeout(resolve, 10)), deadlineAt, signal);
  }
}

function abortSentinelRun(deps) {
  try {
    // A timed-out or cancelled reviewer must not remain running and poison the
    // next serialized request. Do not await abort: denial must remain bounded
    // even if the SDK itself is slow to unwind.
    Promise.resolve(deps.abort?.()).catch(() => undefined);
  } catch { /* denial remains fail-closed */ }
}

/** One serialized, bounded Sentinel turn. A missing/late/malformed verdict denies. */
export async function runSentinelDecisionTurn(session, prompt, deps) {
  const timeoutMs = Number.isSafeInteger(deps.timeoutMs) && deps.timeoutMs > 0 && deps.timeoutMs <= MAX_TIMER_DELAY_MS
    ? deps.timeoutMs
    : DEFAULT_SENTINEL_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;
  if (deps.signal?.aborted) {
    return { decision: "deny", reason: "Sentinel permission request was cancelled." };
  }
  // Do not send a new review into a still-running persistent Sentinel session:
  // Pi may admit it as a steer, allowing the previous request's run to consume
  // the new prompt and produce a verdict for the wrong permission request. A
  // settle notification can race the session's running-state transition, so
  // re-arm until the session is observably idle or the shared deadline expires.
  while (session.isRunning()) {
    const existing = deps.runSettles();
    try {
      await withDeadline(existing.promise, deadlineAt, deps.signal);
      await waitForSessionIdle(session, deadlineAt, deps.signal);
    } catch {
      abortSentinelRun(deps);
      return { decision: "deny", reason: "Sentinel's previous request did not settle." };
    } finally { existing.cancel(); }
  }
  const boundary = session.entries().length;
  const arm = deps.runSettles();
  try {
    // Cancellation can arrive after the previous reviewer turn settles but
    // before this request is dispatched. Do not start a model turn for a
    // request whose caller has already withdrawn it.
    if (deps.signal?.aborted) throw new Error("Sentinel permission request was cancelled");
    await withDeadline(Promise.resolve(session.sendPrompt(prompt)), deadlineAt, deps.signal);
    await withDeadline(arm.promise, deadlineAt, deps.signal);
    await waitForSessionIdle(session, deadlineAt, deps.signal);
    // Tool-using reviewers may emit intermediate assistant commentary before their final verdict.
    // Parse only the last assistant text message; concatenating the whole turn would
    // reject a valid final JSON decision merely because the model narrated an inspection.
    const allEntries = session.entries();
    const turnEntries = allEntries.slice(boundary);
    if (deps.validateTurn && !deps.validateTurn(turnEntries, allEntries, boundary)) {
      return { decision: "deny", reason: "Sentinel did not successfully retrieve the owning worker's task history; execution was denied." };
    }
    const answer = turnEntries.map(assistantText).filter(Boolean).at(-1) ?? "";
    return parseSentinelDecision(answer);
  } catch (error) {
    abortSentinelRun(deps);
    return { decision: "deny", reason: error instanceof Error ? error.message : "Sentinel could not complete its decision." };
  } finally {
    arm.cancel();
  }
}
