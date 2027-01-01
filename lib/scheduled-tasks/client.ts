import type { ScheduledRun, ScheduledTaskView } from "./types";
import { errorMessage } from "../errors.ts";
import { DEFAULT_FETCH_TIMEOUT_MS, fetchWithDeadline, readJsonWithDeadline } from "../fetch-timeout.ts";

/** Browser-side wrappers for /api/scheduled-tasks. Import nothing server-only here. */

export class ScheduledApiError extends Error {
  readonly status: number;
  readonly code?: string;
  /** i18n key and parameters for a validation error, so the page can show it in the reader's language. */
  readonly key?: string;
  readonly params?: Record<string, string | number>;

  constructor(
    message: string,
    status: number,
    code?: string,
    key?: string,
    params?: Record<string, string | number>,
  ) {
    super(message);
    this.name = "ScheduledApiError";
    this.status = status;
    this.code = code;
    this.key = key;
    this.params = params;
  }
}

const BASE = "/api/scheduled-tasks";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? "GET";
  const requestInit: RequestInit = {
    cache: "no-store",
    ...init,
    headers: init?.body ? { "Content-Type": "application/json", ...init.headers } : init?.headers,
  };
  // A list drives visible loading states and can sit behind the browser's SSE connection
  // pool. Bound both headers and the body for reads; never retry a mutating request after
  // an ambiguous timeout, because the scheduler may already have stored the task.
  const response = method === "GET"
    ? await fetchWithDeadline(`${BASE}${path}`, DEFAULT_FETCH_TIMEOUT_MS, requestInit)
    : await fetch(`${BASE}${path}`, requestInit);
  const body = (method === "GET" && response.ok
    ? await readJsonWithDeadline(response, DEFAULT_FETCH_TIMEOUT_MS)
    : await response.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
    key?: string;
    params?: Record<string, string | number>;
  } & Record<string, unknown>;
  if (!response.ok) {
    throw new ScheduledApiError(body.error ?? `HTTP ${response.status}`, response.status, body.code, body.key, body.params);
  }
  return body as T;
}

export interface TaskInput {
  name?: string;
  description?: string | null;
  prompt?: string;
  cwd?: string;
  schedule?:
    | { kind: "manual" }
    | { kind: "cron"; expr: string; timezone?: string }
    | { kind: "once"; at: string };
  model?: { provider: string; modelId: string } | null;
  /** The prompt's images, base64 as the composer carries them. `null` clears them. */
  images?: { data: string; mimeType: string }[] | null;
  /** The conversation a run prompts (the composer's Send Later). `null` drops it. */
  targetSessionId?: string | null;
  /**
   * The entry the run branches to in that conversation before prompting — the prompt an
   * "Edit from here" rewrite replaced. `null` drops it (a plain send-to-conversation). */
  targetLeafId?: string | null;
  thinkingLevel?: string | null;
  toolPreset?: "none" | "read-only" | "default" | "full";
  maxDurationMin?: number;
  enabled?: boolean;
  acknowledgeUnattendedWrites?: boolean;
  /** Internal compare-and-swap guard for best-effort background metadata updates. */
  expectedUpdatedAt?: string;
}

export interface CronPreview {
  valid: boolean;
  error?: string;
  key?: string;
  params?: Record<string, string | number>;
  timezone?: string;
  nextRuns?: string[];
}

export interface SchedulerOwnerInfo {
  pid: number;
  startedAt: string;
  heartbeatAt: string;
  fresh: boolean;
  alive: boolean;
}

/**
 * Which process fires the tasks, and why that one.
 *
 * `ownerKind: "runtime"` is the normal answer and the useful sentence: the Pi SDK runtime owns the
 * schedule, so tasks fire with the web server closed. `"web"` means this server is the clock, and
 * `reason` says why (it is not running, it is an older build, the environment chose it) - a user
 * told "another window owns the schedule" while no window is running it is being lied to.
 */
export type SchedulerOwnerKind = "runtime" | "web";
export interface SchedulerListOwner {
  owner: boolean;
  ownerInfo: SchedulerOwnerInfo | null;
  ownerKind: SchedulerOwnerKind;
  reason: string;
  runtimePid: number | null;
}

export const scheduledApi = {
  list: () => request<{ tasks: ScheduledTaskView[]; scheduler: SchedulerListOwner }>(""),
  get: (id: string) => request<{ task: ScheduledTaskView }>(`/${encodeURIComponent(id)}`),
  create: (input: TaskInput) =>
    request<{ task: ScheduledTaskView }>("", { method: "POST", body: JSON.stringify(input) }),
  update: (id: string, patch: TaskInput) =>
    request<{ task: ScheduledTaskView }>(`/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  remove: (id: string) => request<{ success: true }>(`/${encodeURIComponent(id)}`, { method: "DELETE" }),
  run: (id: string) => request<{ run: ScheduledRun }>(`/${encodeURIComponent(id)}/run`, { method: "POST" }),
  runs: (id: string, options: { before?: string; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (options.before) query.set("before", options.before);
    if (options.limit) query.set("limit", String(options.limit));
    const text = query.toString();
    const suffix = text ? `?${text}` : "";
    return request<{ runs: ScheduledRun[]; hasMore: boolean }>(`/${encodeURIComponent(id)}/runs${suffix}`);
  },
  markSeen: (id: string, runId: string) =>
    request<{ run: ScheduledRun }>(`/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/seen`, { method: "POST" }),
  preview: (expr: string, timezone?: string) =>
    request<CronPreview>("/preview", { method: "POST", body: JSON.stringify({ expr, ...(timezone ? { timezone } : {}) }) }),
  takeoverScheduler: () =>
    request<{ owner: boolean }>("/scheduler/takeover", { method: "POST" }),
};

/** An error from the API in the reader's language, falling back to the English message. */
export function apiErrorText(
  error: unknown,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (error instanceof ScheduledApiError && error.key) return t(error.key, error.params);
  return errorMessage(error);
}
