const MAX_REASON_CHARS = 2_000;

const DEFAULT_SENTINEL_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Read a positive millisecond timeout without allowing Node's timer overflow behavior. */
export function resolveSentinelTimeoutMs(value, fallback = DEFAULT_SENTINEL_TIMEOUT_MS) {
  if (typeof value !== "string" || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_TIMER_DELAY_MS
    ? parsed
    : fallback;
}

export function parseSentinelDecision(text) {
  const value = findLastDecisionObject(String(text ?? ""));
  if (!value || Object.keys(value).some((key) => key !== "decision" && key !== "reason")) {
    return { decision: "deny", reason: "Sentinel returned an invalid decision; execution was denied." };
  }
  if (value.decision !== "approve" && value.decision !== "deny") {
    return { decision: "deny", reason: "Sentinel returned an unknown decision; execution was denied." };
  }
  const reason = typeof value.reason === "string" ? value.reason.trim().slice(0, MAX_REASON_CHARS) : "";
  if (!reason) return { decision: "deny", reason: "Sentinel did not provide a valid reason; execution was denied." };
  return { decision: value.decision, reason };
}

function findLastDecisionObject(text) {
  let result = null;
  let foundDecision = false;
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0, quoted = false, escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === "{") depth += 1;
      else if (char === "}" && --depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, index + 1));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "decision" in parsed) {
            // The reviewer contract permits exactly one decision object. Accepting
            // the last of several makes contradictory output order-dependent and
            // can turn an earlier denial into an approval.
            if (foundDecision) return null;
            result = parsed;
            foundDecision = true;
          }
        } catch {}
        break;
      }
    }
  }
  return result;
}

function assistantText(entry) {
  if (entry?.type !== "message" || entry.message?.role !== "assistant") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
}

function withDeadline(promise, timeoutMs, signal) {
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
    const timer = setTimeout(() => finish(new Error("Sentinel decision timed out")), timeoutMs);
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

/** One serialized, bounded Sentinel turn. A missing/late/malformed verdict denies. */
export async function runSentinelDecisionTurn(session, prompt, deps) {
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : 180_000;
  if (session.isRunning()) {
    const existing = deps.runSettles();
    try { await withDeadline(existing.promise, timeoutMs, deps.signal); }
    catch { return { decision: "deny", reason: "Sentinel's previous request did not settle." }; }
    finally { existing.cancel(); }
  }
  const boundary = session.entries().length;
  const arm = deps.runSettles();
  try {
    await withDeadline(Promise.resolve(session.sendPrompt(prompt)), timeoutMs, deps.signal);
    await withDeadline(arm.promise, timeoutMs, deps.signal);
    const answer = session.entries().slice(boundary).map(assistantText).filter(Boolean).join("\n");
    return parseSentinelDecision(answer);
  } catch (error) {
    return { decision: "deny", reason: error instanceof Error ? error.message : "Sentinel could not complete its decision." };
  } finally {
    arm.cancel();
  }
}
