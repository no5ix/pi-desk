/**
 * Send Later: a composer prompt that waits for a moment the reader chose.
 *
 * The feature is not a second scheduler. A Send Later send is a `Scheduled task`
 * of the `Once` kind (`lib/scheduled-tasks/types.ts` — `{ kind: "once", at }`)
 * pointed at one conversation, so the existing scheduler, lease, run index and
 * the Scheduled page all describe it. This module holds the parts that are the
 * composer's own: the moment presets, the pill's label, and the task input that
 * carries a prompt into a session at that moment.
 */

import { MAX_DURATION_MINUTES, MAX_NAME_LENGTH } from "./scheduled-tasks/types.ts";
import type { ScheduledTaskView } from "./scheduled-tasks/types";
import type { TaskInput } from "./scheduled-tasks/client";
import type { Base64ImageAttachment } from "./image-attachments";

/** A moment this close to now is "immediately", not later: the pill refuses it. */
export const SEND_LATER_MIN_FUTURE_MS = 15_000;

/** The `+` › Send Later page's quick moments. "custom" is the reader's own picker. */
export type SendLaterPresetId = "in15m" | "in30m" | "in1h" | "in3h" | "tonight" | "tomorrow" | "custom";

export const SEND_LATER_PRESETS: readonly SendLaterPresetId[] = [
  "in15m", "in30m", "in1h", "in3h", "tonight", "tomorrow",
];

/** The moment one preset stands for, in the viewer's own clock. */
export function sendLaterPresetTime(id: SendLaterPresetId, now: Date = new Date()): number | null {
  const MINUTE = 60_000;
  switch (id) {
    case "in15m": return now.getTime() + 15 * MINUTE;
    case "in30m": return now.getTime() + 30 * MINUTE;
    case "in1h": return now.getTime() + 60 * MINUTE;
    case "in3h": return now.getTime() + 180 * MINUTE;
    case "tonight": {
      const at = new Date(now);
      at.setHours(21, 0, 0, 0);
      // Past 21:00 the "tonight" row means the coming evening, not one that has passed.
      if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
      return at.getTime();
    }
    case "tomorrow": {
      const at = new Date(now);
      at.setHours(9, 0, 0, 0);
      at.setDate(at.getDate() + 1);
      return at.getTime();
    }
    case "custom":
      return null;
  }
}

/**
 * The pill's label: `12/06/2026, 23:30` — 24-hour, in the viewer's locale.
 *
 * `hourCycle: "h23"` is deliberate, not locale default. The custom moment is a native
 * `datetime-local`, which follows the browser locale's clock — a 12-hour en-US field carries an
 * AM/PM segment, and a reader who types the time they see on the wall clock into a field whose
 * AM/PM segment kept its previous value arms a moment **12 hours off** (the reported "Send Later
 * totally didn't work": a prompt armed at 11:56 for 11:57 fires at 11:57 PM, not 11:57). Every
 * label the app prints — the pill, the preset rows, the tooltips, the sidebar's waiting rows and
 * the scheduled task's own name — must therefore read in the same 24-hour ink as the field's
 * Hour/Minute segments, so the AM/PM segment is the only 12-hour thing on the screen and the
 * {@link sendLaterIsProbableAmPmSlip} hint can call it out by name.
 */
export function formatSendLaterTime(atMs: number, locale?: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short", hourCycle: "h23" }).format(new Date(atMs));
  } catch {
    return new Date(atMs).toLocaleString(undefined, { hourCycle: "h23" });
  }
}

/** How far off the moment is, for the pill's tooltip: `in 25 min`, `in 3 h`. */
export function formatSendLaterRelative(atMs: number, nowMs: number = Date.now()): string {
  const minutes = Math.round((atMs - nowMs) / 60_000);
  if (minutes < 1) return "in less than a minute";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} d`;
}

/** The sidebar row's trailing label: the moment as a distance, `25m`, `3h`, `2d`. */
const SEND_LATER_COMPACT_UNITS: ReadonlyArray<readonly [Intl.NumberFormatOptions["unit"], number]> = [
  ["minute", 60_000],
  ["hour", 3_600_000],
  ["day", 86_400_000],
  ["week", 7 * 86_400_000],
  ["month", 30 * 86_400_000],
  ["year", 365 * 86_400_000],
];

/**
 * How far off the moment is, in the width of a sidebar row's time column: `25m`, `3h`, `2d`.
 *
 * The sidebar's own compact clock counts backwards from now and clamps a future moment to
 * "now", which is the wrong news for a prompt that has not been sent — the row would read as a
 * conversation that was active this second. This counts forwards, on the same unit ladder, in
 * the reader's locale.
 */
export function formatSendLaterCompactTime(
  atMs: number,
  locale?: string,
  nowMs: number = Date.now(),
): string {
  const distanceMs = atMs - nowMs;
  if (!Number.isFinite(distanceMs)) return "";
  try {
    if (distanceMs < 60_000) {
      return new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" }).format(0, "second");
    }
    let index = 0;
    while (
      index + 1 < SEND_LATER_COMPACT_UNITS.length
      && distanceMs >= SEND_LATER_COMPACT_UNITS[index + 1][1]
    ) {
      index += 1;
    }
    const [unit, size] = SEND_LATER_COMPACT_UNITS[index];
    return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" })
      .format(Math.floor(distanceMs / size));
  } catch {
    return formatSendLaterRelative(atMs, nowMs);
  }
}

/** A moment the app will accept: it has to lie ahead of now. */
export function sendLaterTimeIsValid(atMs: number, nowMs: number = Date.now()): boolean {
  return Number.isFinite(atMs) && atMs - nowMs >= SEND_LATER_MIN_FUTURE_MS;
}

/** How far ahead a moment must lie before the AM/PM slip hint can call it a suspect. */
const SLIP_MIN_AHEAD_MS = 11.5 * 3_600_000;
/** How far ahead is the ceiling: a real "tomorrow morning" is never an AM/PM slip. */
const SLIP_MAX_AHEAD_MS = 12.5 * 3_600_000;
/** How close the moment's wall-clock time must sit to the current wall clock to be a slip. */
const SLIP_WALL_CLOCK_TOLERANCE_MIN = 45;

/**
 * Whether the armed moment is almost certainly the reader's wall-clock time on the **wrong
 * half of the day**.
 *
 * The trap is the 12-hour AM/PM segment of a native `datetime-local`: the reader at 11:56 types
 * `11` `57` meaning "one minute from now", the field keeps its previous AM/PM segment, and the
 * moment arms at 11:57 **PM** — 12 hours ahead, silent, enabled. The scheduler honours it exactly;
 * the reader sees "nothing happened". The shape that says it: the moment lies 11.5–12.5 hours
 * ahead, and its hour and minute sit within 45 minutes of the wall clock right now — a moment the
 * reader meant to be sooner, landed on the far side of noon. A real "tonight 21:00" (9 h away)
 * and a real "tomorrow 09:00" (21 h away) are never flagged; the hint is a sentence, never a
 * refusal, because 11:57 PM tonight is a legitimate thing to mean.
 */
export function sendLaterIsProbableAmPmSlip(atMs: number, nowMs: number = Date.now()): boolean {
  if (!Number.isFinite(atMs) || !Number.isFinite(nowMs)) return false;
  const ahead = atMs - nowMs;
  if (ahead < SLIP_MIN_AHEAD_MS || ahead > SLIP_MAX_AHEAD_MS) return false;
  const at = new Date(atMs);
  const now = new Date(nowMs);
  const atMinutes = at.getHours() * 60 + at.getMinutes();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  // Compare on the 12-hour face: 23:57 is 1 minute from 11:56, and a genuine slip sits within the
  // tolerance of the current wall clock on that face.
  const faceDelta = Math.abs(atMinutes - nowMinutes) % 720;
  return Math.min(faceDelta, 720 - faceDelta) <= SLIP_WALL_CLOCK_TOLERANCE_MIN;
}

/** `datetime-local` value for a moment, in the viewer's own time zone. */
export function toSendLaterInputValue(atMs: number): string {
  const date = new Date(atMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fromSendLaterInputValue(value: string): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

/** The moment a fresh pill offers: the next quarter hour, so a send is never "now". */
export function defaultSendLaterTime(nowMs: number = Date.now()): number {
  const QUARTER = 15 * 60_000;
  return Math.ceil((nowMs + SEND_LATER_MIN_FUTURE_MS) / QUARTER) * QUARTER;
}

export interface SendLaterRequest {
  /** The composed prompt, exactly as a normal send would carry it. */
  prompt: string;
  images?: Base64ImageAttachment[];
  cwd: string;
  atMs: number;
  /** The conversation this prompt belongs to. Absent means the run opens its own session. */
  sessionId?: string | null;
  /**
   * The prompt this one replaces, in that conversation — the entry a "Edit from here" rewrite
   * branched from. The scheduled run moves the branch there before it prompts: pi keeps the
   * leaf in memory, so the conversation the reader left at that prompt is not where the run
   * opens it hours later. Absent is an ordinary Send Later: the prompt lands at the end.
   */
  leafId?: string | null;
  /**
   * The title of that conversation. The Scheduled page rows name a Send Later by the
   * conversation it belongs to — the reader navigates from that row back to the chat, and
   * the conversation's name is what they recognise there. A prompt's first line is the
   * fallback only when the conversation has no title yet (a chat created for this send).
   */
  sessionTitle?: string | null;
  model?: { provider: string; modelId: string } | null;
  thinkingLevel?: TaskInput["thinkingLevel"];
  /** Explicitly inherited or selected permissions for a Send Later task. */
  toolPreset?: TaskInput["toolPreset"];
  /** Required when the selected preset can write files or run commands. */
  acknowledgeUnattendedWrites?: boolean;
}

/**
 * The task name is what the Scheduled page shows for this send: the conversation the
 * prompt belongs to, not the prompt's own first words. A scheduled `continue` names
 * nothing; the conversation it is sent into names everything, and it is the row the reader
 * follows back to that chat.
 */
export function sendLaterTaskName(prompt: string, atMs: number, locale?: string, sessionTitle?: string | null): string {
  const label = (sessionTitle?.replace(/\s+/g, " ").trim() || prompt.replace(/\s+/g, " ").trim()).slice(0, 48);
  const stamp = formatSendLaterTime(atMs, locale).replace(/[/,]/g, "-");
  const name = label ? `${SEND_LATER_TASK_PREFIX}${stamp} · ${label}` : `${SEND_LATER_TASK_PREFIX}${stamp}`;
  return name.slice(0, MAX_NAME_LENGTH);
}

/** The room the collision counter keeps in `uniqueSendLaterName` (` (1000)` is the widest). */
const NAME_UNIQUE_SUFFIX_RESERVE = 8;
/** Past this counter the name is built from the clock instead of counting further. */
const NAME_UNIQUE_MAX_SUFFIX = 1000;

/**
 * The same name, made free of the names other tasks already hold.
 *
 * A Send Later name is generated, never typed: the send's moment and the conversation make it,
 * so two prompts scheduled into one conversation in the same minute are **the same string** (the
 * stamp is minute-precision, and the composer's own default is the next quarter hour, so two
 * sends in a row routinely share it). The scheduler refuses a duplicate task name, so the reader
 * who wrote two prompts was answered with a sentence about a name they never chose and the second
 * prompt's words fell back into the composer. The counter goes on the name's end:
 * {@link sendLaterRowTitle} reads everything after the moment as the conversation, so the sidebar
 * row, the chat's waiting card and the Scheduled page all show the one name the task carries.
 *
 * Comparison follows the server's rule — trimmed, case-insensitive.
 */
export function uniqueSendLaterName(name: string, takenNames: Iterable<string>): string {
  const taken = new Set<string>();
  for (const other of takenNames) {
    const trimmed = other.trim().toLowerCase();
    if (trimmed) taken.add(trimmed);
  }
  const isFree = (candidate: string) => !taken.has(candidate.trim().toLowerCase());
  if (isFree(name)) return name;
  const base = name.slice(0, MAX_NAME_LENGTH - NAME_UNIQUE_SUFFIX_RESERVE);
  for (let n = 2; n <= NAME_UNIQUE_MAX_SUFFIX; n += 1) {
    const candidate = `${base} (${n})`;
    if (isFree(candidate)) return candidate;
  }
  return `${base} (${Date.now().toString(36)})`;
}

/** The preset a Send Later task carries: the caller's, or the safe default when none was resolved. */
function toolPresetOf(request: SendLaterRequest): NonNullable<TaskInput["toolPreset"]> {
  return request.toolPreset ?? "read-only";
}

/** A write preset needs the scheduler's acknowledgement; Send Later answers it for its own prompt. */
function acknowledgesWrites(request: SendLaterRequest): boolean {
  const preset = toolPresetOf(request);
  return request.acknowledgeUnattendedWrites === true || preset === "default" || preset === "full";
}

/**
 * The `Once` task that carries a composer prompt into a conversation at the chosen
 * moment. The preset is the conversation's own, as the caller resolved it — a pinned
 * selection as-is, or the live tool list read back when the conversation follows
 * `settings.json` `defaultTools` — so the Scheduled page names what the prompt will
 * actually run with instead of a safe default the reader never chose. Absent, it stays
 * `read-only`: scheduling never widens permissions on its own. A write preset's guard
 * (`acknowledgeUnattendedWrites`) is answered here by the app, for a prompt the reader
 * composed and timed themselves. In a targeted run the conversation keeps the tools it
 * already has; the preset is what a run that opens a session of its own gets.
 */
export function buildSendLaterTaskInput(
  request: SendLaterRequest,
  locale?: string,
): TaskInput {
  const at = new Date(request.atMs).toISOString();
  const images = request.images?.length
    ? request.images.map((image) => ({ data: image.data, mimeType: image.mimeType }))
    : null;
  return {
    name: sendLaterTaskName(request.prompt, request.atMs, locale, request.sessionTitle),
    description: null,
    prompt: request.prompt,
    cwd: request.cwd,
    schedule: { kind: "once", at },
    model: request.model ?? null,
    thinkingLevel: request.thinkingLevel ?? null,
    // Do not silently widen permissions merely because the prompt is scheduled.
    toolPreset: toolPresetOf(request),
    // A Send Later run is a prompt of the reader's own conversation, not an
    // unattended job: the scheduler's 30-minute default would cut a long turn.
    maxDurationMin: MAX_DURATION_MINUTES,
    enabled: true,
    ...(acknowledgesWrites(request) ? { acknowledgeUnattendedWrites: true } : {}),
    ...(request.sessionId ? { targetSessionId: request.sessionId } : {}),
    // A branch belongs to a conversation, so it rides only with the conversation it names.
    ...(request.sessionId && request.leafId ? { targetLeafId: request.leafId } : {}),
    images,
  };
}

/**
 * The name prefix every composer Send Later task carries. One source for the builder
 * (`sendLaterTaskName`) and every reader of the name — the run notification's title decides
 * "Scheduled task starts" from "Scheduled task finished" off this prefix (the scheduler's
 * `notification-text.ts`), and a drifting literal there is a finished-run sentence on a task
 * that has only just begun.
 */
export const SEND_LATER_TASK_PREFIX = "Send later · ";

/** The task's NAME says Send Later: the run event carries the name, not the schedule. */
export function isSendLaterTaskName(name: string | undefined): boolean {
  return (name ?? "").startsWith(SEND_LATER_TASK_PREFIX);
}

/** A task the composer put there, for the pill's "N pending" and the Scheduled page. */
export function isSendLaterTask(task: { name?: string; schedule?: { kind?: string } }): boolean {
  return task.schedule?.kind === "once" && isSendLaterTaskName(task.name);
}

/** The moment a Send Later task is set to send, or null when it has none (`manual`). */
export function sendLaterMomentMs(task: ScheduledTaskView): number | null {
  if (task.schedule.kind !== "once") return null;
  const at = Date.parse(task.schedule.at);
  return Number.isFinite(at) ? at : null;
}

/**
 * Whether a run of this task has put its prompt into this conversation.
 *
 * A run is the prompt arriving, and the session it names is where the words landed. The id has
 * to be *this* conversation: a run that opened a session of its own (the fallback an older build
 * still takes, and a conversation that had gone) delivered the prompt somewhere the reader did
 * not choose, so their chat keeps showing what it never received. A skipped slot says the same —
 * no session, no prompt.
 */
/**
 * Whether a run of this task has put its prompt into this conversation.
 *
 * A run is the prompt arriving, and the session it names is where the words landed. The id has
 * to be *this* conversation: a run that opened a session of its own (the fallback an older build
 * still takes, and a conversation that had gone) delivered the prompt somewhere the reader did
 * not choose, so their chat keeps showing what it never received.
 *
 * Arrival is read across the task's **whole run history** (`deliveredSessionIds`), not off
 * `lastRun`: a `skipped` slot (the app asleep past the catch-up window) and a later failed run
 * name no session, and both land on top of the run that delivered. A record that names no session
 * says nothing about arrival — it must not undo one, and the waiting card must not come back over
 * a prompt the conversation already has.
 */
export function sendLaterPromptArrived(task: ScheduledTaskView, sessionId: string): boolean {
  const delivered = task.deliveredSessionIds;
  if (Array.isArray(delivered)) return delivered.includes(sessionId);
  // A view from an older build names only its newest run, so a skipped slot written after the
  // delivery can hide the arrival there. That is the whole cost of the older shape.
  const runSessionId = task.lastRun?.sessionId;
  return Boolean(runSessionId) && runSessionId === sessionId;
}

/**
 * The tasks this window saw deliver their prompt into one conversation.
 *
 * The run record is the authority on arrival, and it is right — but the chat reads it through a
 * task-list refetch, while the delivered prompt itself arrives on the *conversation's* event
 * stream. So the bubble lands first and the card catches up a few hundred milliseconds later
 * (the store's debounce plus a list round trip): in that gap the reader saw their words twice,
 * the prompt that had arrived and the dashed waiting card still sitting under it. The scheduler's
 * `run_started` / `run_attention` / `run_finished` frames carry the session the run reached and
 * cross the bus the page already holds, so the card retires on the same news that ends the wait.
 *
 * A task is recorded only with the session its run **reached**: a run that failed before opening
 * the conversation records nothing, and one that opened a different conversation records that
 * other id, so neither is treated as an arrival here and the card keeps the reader's words.
 * A task's sessions accumulate, so a skipped slot or a failed re-run after a delivery does not
 * take the arrival back.
 */
export function sendLaterDeliveredTaskIds(
  deliveries: ReadonlyMap<string, Iterable<string>>,
  sessionId: string | null | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (!sessionId) return ids;
  for (const [taskId, sessions] of deliveries) {
    for (const runSessionId of sessions) {
      if (runSessionId === sessionId) {
        ids.add(taskId);
        break;
      }
    }
  }
  return ids;
}

/**
 * One picture's cheap identity, shared by a task's stored copy and a transcript's image block.
 *
 * The transcript is the thing the reader is looking at, so matching a prompt's pictures across
 * the two stores has to be cheap enough to run on every render of an open conversation: the mime
 * type, the byte length and a slice of the base64 are the same string for the same bytes, and
 * they cost nothing to read off a message that is already in memory.
 *
 * A row that **arrives live** carries no bytes at all: the event stream defers an oversized
 * picture to a per-entry URL (`lib/deferred-message-content.ts`, `lib/agent-event-stream.ts`), so
 * the delivered row of the very prompt this test is about is `{ type: "image", source: { type:
 * "url", … } }`. Reading only `data` made that row look like it had no pictures, the test never
 * fired for an image-bearing prompt, and the waiting card sat under the prompt it waited for — the
 * reported duplication, which is why the URL shape is read here too.
 */
function imageIdentity(image: unknown): string {
  if (!image || typeof image !== "object") return "";
  const record = image as { mimeType?: unknown; data?: unknown; source?: unknown };
  const mime = typeof record.mimeType === "string" ? record.mimeType : "";
  const data = typeof record.data === "string" ? record.data : "";
  if (data) return `${mime}:${data.length}:${data.slice(0, 48)}`;
  const source = record.source as { type?: unknown; url?: unknown; media_type?: unknown } | undefined;
  if (source && source.type === "url") {
    const mediaType = typeof source.media_type === "string" ? source.media_type : mime;
    const url = typeof source.url === "string" ? source.url : "";
    return `${mediaType}:${URL_SOURCED_IMAGE}:${url.length}`;
  }
  return "";
}

/** The marker inside the identity of a picture the row serves from a URL, so its bytes are not comparable. */
const URL_SOURCED_IMAGE = "url";

/**
 * Whether a row's pictures are the prompt's pictures.
 *
 * Inline bytes compare exactly, and that is the strict rule: the same words with a different
 * screenshot is not this delivery. A live row's deferred pictures carry no bytes, so there is
 * nothing to compare with the task's base64 — there the count is the test, which is fair because
 * the words already matched exactly and the row is a row of this conversation.
 */
function transcriptPicturesMatch(wanted: readonly string[], row: readonly string[]): boolean {
  if (row.length < wanted.length) return false;
  const deferred = row.some((identity) => identity.includes(`:${URL_SOURCED_IMAGE}:`));
  if (deferred) return true;
  return wanted.every((identity) => row.includes(identity));
}

/** The words and the pictures of one transcript row, read off either content shape. */
function transcriptRowContent(message: unknown): { text: string; images: string[] } {
  if (!message || typeof message !== "object") return { text: "", images: [] };
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: "", images: [] };
  const images: string[] = [];
  let text = "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const entry = block as { type?: unknown; text?: unknown };
    if (entry.type === "text" && typeof entry.text === "string") text += entry.text;
    else if (entry.type === "image") {
      const identity = imageIdentity(block);
      if (identity) images.push(identity);
    }
  }
  return { text, images };
}

/**
 * Whether this conversation's own transcript already shows the prompt the task carries.
 *
 * The waiting card is *derived* from the Scheduled store, so it can outlive the prompt it waited
 * for: the prompt arrives on the conversation's event stream, and the card retires on the
 * scheduler's frame or the task-list refetch. When neither reaches this window — the page opened
 * the conversation off the sidebar's waiting row, the run landed while the tab was asleep, the
 * task list is mid-refetch, the frame named a session this window has not adopted — the reader
 * sees their words and their pictures **twice**: the delivered row, and the dashed card under it
 * carrying the same prompt and the same attachments. The report says it exactly: "when the Send
 * Later message was triggered, the images and prompt were duplicated once".
 *
 * The transcript is the authority the reader is reading, so it settles the question directly:
 * the same words **and** the same pictures in a user row of this conversation means the prompt
 * has arrived here, whatever the store's frames have managed to say about it. A row with the
 * words and none of the pictures is not the delivery, and neither is a prompt-only match for a
 * task whose pictures are the message. The pictures are compared by bytes when the row carries
 * them and by count when the live stream deferred them to a URL (`transcriptPicturesMatch`) — the
 * image-bearing case is exactly the one the report is about, so the deferred shape must match.
 *
 * The row must also be a row this task **could have delivered**. A prompt that waits is in the
 * transcript only once its run has been scheduled, so a row stamped before the task's
 * `lastScheduledFor` (set at creation, advanced on every run) predates the delivery: it is the
 * reader sending the same sentence by hand, not this prompt arriving. Matching the words alone
 * swallowed the card of a prompt scheduled as a **repeat** of an earlier message — the report "I
 * sent \`don't modify anything, just say hi to me\`, the session completed, then sent the same
 * sentence with Send Later and it never showed up" — the card was retired by the old row the
 * instant the task was created. A row with no stamp matches (older builds, rows handed over
 * mid-run); a task with no dates says nothing about time, and its words stand on their own.
 */
export function sendLaterPromptInTranscript(
  task: Pick<ScheduledTaskView, "prompt" | "images" | "lastScheduledFor" | "createdAt">,
  messages: readonly unknown[] | undefined,
): boolean {
  if (!messages?.length) return false;
  const prompt = (task.prompt ?? "").trim();
  const wanted = (task.images ?? [])
    .map((image) => imageIdentity(image))
    .filter((identity) => identity !== "");
  // A task with neither words nor pictures says nothing about the transcript; never retire on it.
  if (!prompt && wanted.length === 0) return false;
  const deliveryFloorMs = sendLaterDeliveryFloorMs(task);
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if ((message as { role?: unknown }).role !== "user") continue;
    const { text, images } = transcriptRowContent(message);
    const rowText = text.trim();
    // The words must match exactly: a prompt-only task matches a prompt-only row, and an
    // images-only task (an empty prompt with attachments) matches a row with no words.
    if (rowText !== prompt) continue;
    if (wanted.length > 0 && !transcriptPicturesMatch(wanted, images)) continue;
    const rowMs = transcriptRowTimestampMs(message);
    if (deliveryFloorMs !== null && rowMs !== null && rowMs < deliveryFloorMs) continue;
    return true;
  }
  return false;
}

/** The earliest moment a row of this conversation can be this task's delivery, in epoch ms. */
function sendLaterDeliveryFloorMs(
  task: Pick<ScheduledTaskView, "lastScheduledFor" | "createdAt">,
): number | null {
  for (const value of [task.lastScheduledFor, task.createdAt]) {
    if (typeof value !== "string") continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/** The row's own stamp in epoch ms, or null when the row carries none (match on its words). */
function transcriptRowTimestampMs(message: unknown): number | null {
  const value = (message as { timestamp?: unknown } | null)?.timestamp;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * The prompts this conversation is still waiting for, oldest moment first.
 *
 * A Send Later prompt lives in the Scheduled store, not in the session file: it is a real
 * `Once` task, so the chat's waiting card is *derived* from that list and never a second
 * copy of the prompt. Everything that ends the wait ends the card by the same route — the
 * composer's × and the Scheduled page's Delete both remove the task, and a run that **lands in
 * this conversation** means the prompt has arrived here, where it reads as an ordinary prompt.
 * A task whose run came back from a different session is still a card: the words are the
 * reader's and this chat has not seen them, and the card's × is how they take the prompt back.
 * A paused one still is: it waits for the reader to switch it back on.
 *
 * `deliveredTaskIds` is the same test read off the event stream instead of the task list
 * (`sendLaterDeliveredTaskIds`): it retires the card the moment the run's session is known,
 * in the frame the prompt's own bubble arrives, and the refetch confirms what it already said.
 *
 * `transcriptMessages` is the last and most direct of the three arrivals: the conversation's own
 * rows (`sendLaterPromptInTranscript`). It is the one that cannot be late, so a prompt that is
 * visibly in this chat never has a second copy of itself in the card below it.
 *
 * `sendNowTaskIds` are the tasks this page pressed **Send now** on: the prompt is already on its
 * way as the conversation's own user row, so the card retires at the click. Until the run's entry
 * lands, the task still targets this conversation with the prompt "not arrived" — without this
 * filter the waiting card reappears mid-flight, the report "the send later message would
 * incorrectly appear again above the chat composer".
 */
/**
 * Which New Session pages of a folder host the folder-targeted sends, in THIS browser.
 *
 * A folder-targeted Send Later names a folder, not a conversation, and the waiting card
 * belongs to the page that scheduled it - the page the reader left the prompt on. A fresh
 * **New session** for the same folder is a clean page: it must not reopen the previous
 * send (the report "when i try to open another new session page, it would incorrectly open
 * the previous new session"). And the sidebar's synthetic row - the send's own row - opens
 * that page on purpose, so it marks the page first ("click that new session title ... it
 * should open" the page with the waiting card). The record is browser-local by design:
 * it is which page this browser is showing, not a server fact, and a reload keeps the
 * card exactly where the reader left it.
 */
const DOCK_PAGE_PREFIX = "pi-web:send-later-dock:";
const DOCK_PAGE_MAX = 20;

export function readSendLaterDockIds(cwd: string | null | undefined): string[] {
  if (!cwd || typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(DOCK_PAGE_PREFIX + cwd);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function markSendLaterDockPage(cwd: string | null | undefined, taskId: string): void {
  if (!cwd || typeof window === "undefined") return;
  const ids = readSendLaterDockIds(cwd).filter((id) => id !== taskId);
  ids.push(taskId);
  try {
    window.localStorage.setItem(DOCK_PAGE_PREFIX + cwd, JSON.stringify(ids.slice(-DOCK_PAGE_MAX)));
  } catch {
    // A full localStorage keeps the card on the page that scheduled it in memory; the
    // sidebar's synthetic row remains the durable way back to the send.
  }
}

export function clearSendLaterDockPage(cwd: string | null | undefined): void {
  if (!cwd || typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(DOCK_PAGE_PREFIX + cwd);
  } catch { /* nothing to clear */ }
}

export function pendingSendLaterTasks(
  tasks: readonly ScheduledTaskView[],
  sessionId: string | null | undefined,
  deliveredTaskIds?: ReadonlySet<string>,
  transcriptMessages?: readonly unknown[],
  newSessionCwd?: string | null,
  sendNowTaskIds?: ReadonlySet<string>,
  folderPageTaskIds?: ReadonlySet<string>,
): ScheduledTaskView[] {
  // A conversation's own card is the task that names it. On a New Session page there is no
  // conversation yet: the task names the folder, and the runner mints the conversation when
  // the moment arrives - the waiting card belongs to the page that scheduled it until then.
  if (!sessionId && !newSessionCwd) return [];
  return tasks
    .filter((task) =>
      (task.targetSessionId
        ? task.targetSessionId === sessionId
        // A folder-targeted send is hosted by the New Session page that scheduled it (and by
        // the page the sidebar's row just opened for it), not by every fresh New session of
        // the folder: the per-cwd browser record is the page's claim on the send.
        : Boolean(newSessionCwd) && task.cwd === newSessionCwd && (folderPageTaskIds?.has(task.id) ?? false))
      // "the prompt already arrived" is a question about a conversation; the folder-targeted
      // task has none yet - the runner mints it at the moment.
      && (!sessionId || !sendLaterPromptArrived(task, sessionId))
      && !(deliveredTaskIds?.has(task.id) ?? false)
      && !(sendNowTaskIds?.has(task.id) ?? false)
      && !sendLaterPromptInTranscript(task, transcriptMessages)
      && isSendLaterTask(task))
    .sort((a, b) => (sendLaterMomentMs(a) ?? 0) - (sendLaterMomentMs(b) ?? 0));
}
