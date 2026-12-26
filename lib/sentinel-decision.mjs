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

export function parseSentinelDecision(text) {
  let value;
  try {
    // The reviewer contract is a single JSON object, not a JSON fragment
    // extracted from prose, Markdown, or a response containing multiple verdicts.
    value = JSON.parse(String(text ?? "").trim());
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
  if (session.isRunning()) {
    const existing = deps.runSettles();
    try { await withDeadline(existing.promise, deadlineAt, deps.signal); }
    catch {
      abortSentinelRun(deps);
      return { decision: "deny", reason: "Sentinel's previous request did not settle." };
    }
    finally { existing.cancel(); }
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
    // Tool-using reviewers may emit intermediate assistant commentary before their final verdict.
    // Parse only the last assistant text message; concatenating the whole turn would
    // reject a valid final JSON decision merely because the model narrated an inspection.
    const answer = session.entries().slice(boundary).map(assistantText).filter(Boolean).at(-1) ?? "";
    return parseSentinelDecision(answer);
  } catch (error) {
    abortSentinelRun(deps);
    return { decision: "deny", reason: error instanceof Error ? error.message : "Sentinel could not complete its decision." };
  } finally {
    arm.cancel();
  }
}
