import { SessionManager } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import webpush from "web-push";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { formatCompletionSummary } from "./completion-notification";
import { enLocale } from "./i18n/messages/en";
import { getLocalePlugin } from "./i18n/registry";
import { zhCNLocale } from "./i18n/messages/zh-CN";
import { getAgentDir } from "./session-reader";
import { isTailscaleLoginAllowed } from "./remote-access";
import { isRelayDevicePaired } from "./relay/runtime";
import { readEffectiveNetworkProxy } from "./network-proxy";
import { PUSH_TTL_SECONDS, sessionNotificationTag } from "./notification-tags";

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  locale: string;
  /** The Tailscale login that subscribed through Settings › Remote access; absent for this computer's own browser. */
  login?: string;
  /** The relay device that subscribed through the encrypted relay; absent otherwise. */
  relayDevice?: string;
}

interface PushStateFile {
  vapidKeys: { publicKey: string; privateKey: string };
  subscriptions: PushSubscriptionRecord[];
}

interface WebPushEnvironment {
  send: (
    subscription: PushSubscriptionRecord,
    payload: string,
    vapidKeys: PushStateFile["vapidKeys"],
  ) => Promise<void>;
  /** The deadline for one send; defaults to `PUSH_SEND_TIMEOUT_MS`. Tests shorten it. */
  sendTimeoutMs?: number;
  /** The whole batch's budget; defaults to `PUSH_SEND_BUDGET_MS`. Tests shorten it. */
  sendBudgetMs?: number;
  /** Sends in flight at once; defaults to `PUSH_SEND_CONCURRENCY`. Tests narrow it. */
  concurrency?: number;
  /** The clock the batch budget is asked of; defaults to `Date.now`. Tests drive it. */
  now?: () => number;
  loadState: () => PushStateFile | null;
  saveState: (state: PushStateFile) => void;
  generateVapidKeys: () => PushStateFile["vapidKeys"];
  listSessionNames: () => Promise<Map<string, string>>;
  /** Whether a remote subscriber's login is still let in; a revoked phone stops getting titles and prompts. */
  isLoginAllowed?: (login: string) => boolean;
  /** Whether a relay device is still paired; a revoked phone stops getting pushes. */
  isRelayDevicePaired?: (deviceId: string) => boolean;
}

/** What happened in a session: a run finished, failed, or is waiting on a dialog. */
export type SessionPushEvent =
  | { kind: "complete"; startedAt?: number; endedAt?: number }
  | { kind: "failed"; detail?: string }
  | { kind: "attention"; detail?: string };
/**
 * One scheduled run's push, already in the reader's words: the sender owns the sentence (the
 * scheduler's process builds it from `scheduled.notify.*`), the push service only delivers it.
 * A session run's payload is derived from the session (`sessionPushPayload`); a scheduled run has
 * a task name, a status and a length, so its caller says the sentence and this file carries it.
 */
export interface RunPushPayload {
  title: string;
  body: string;
  url: string;
  /** One notification per run and kind, so a repeat replaces the first instead of stacking. */
  tag: string;
  sentAt?: number;
}

export interface WebPushNotifier {
  getVapidPublicKey: () => string;
  addSubscription: (subscription: PushSubscriptionRecord) => void;
  removeSubscription: (endpoint: string) => boolean;
  hasSubscription: (endpoint: string) => boolean;
  /**
   * One session's news. `sessionName`: the caller's copy of the title (null = untitled);
   * omitted, it is looked up. A `complete` event is only worth sending when it can speak
   * the format — the session's name and a span (`completionAnnouncement`); `announceRunEnd`
   * is the sender and it refuses the rest. The answer is what the push service said, so a
   * finished run's notice can report a channel that stayed silent.
   */
  notifySessionEvent: (sessionId: string, event: SessionPushEvent, sessionName?: string | null) => Promise<PushDelivery>;
  /**
   * One scheduled run's news, to every deliverable subscription. The payload is built per
   * subscriber locale; a locale for which the caller cannot say the sentence at all (it answers
   * `null`) sends nothing to anybody - an empty banner is not a notice.
   */
  notifyRun: (payloadFor: (locale: string) => RunPushPayload | null) => Promise<PushDelivery>;
  /** Send a test notification to one subscription; false when it is not registered. */
  sendTest: (endpoint: string) => Promise<boolean>;
}

function stateFilePath(): string {
  return join(getAgentDir(), "web-push.json");
}

/**
 * VAPID subject must be a valid `mailto:` or `https:` URL. Apple's push
 * service rejects requests whose subject is not a syntactically valid URL
 * (e.g. the previously used `mailto:pi-web@localhost`, which Apple answers
 * with 403 BadJwtToken), so default to the project homepage and let operators
 * override it via PI_WEB_PUSH_SUBJECT.
 */
export function vapidSubject(): string {
  const configured = process.env.PI_WEB_PUSH_SUBJECT?.trim();
  if (configured) return configured;
  return "https://github.com/agegr/pi-web";
}

// Ask the push service to deliver immediately, and keep a message only while it is still
// news. Two halves of one decision, learned the hard way:
//
//  - No TTL at all let iOS defer a finished task to an arbitrary later wake-up window
//    (3e9fcfa5), so sends say `urgency: high`.
//  - The four-week TTL that went in with it (2 419 200 s) is why a phone that was off,
//    offline, or in a Focus mode woke up to a stack of notifications for tasks that
//    finished days ago: RFC 8030 says a push service stores a message for at least its TTL
//    while the subscriber cannot be reached, and delivers the stored pile when it can
//    again. A completion notice is worth minutes, so a send that cannot land soon is
//    dropped. The phone misses a task it was not watching, which beats a burst of stale
//    banners whose "This notification pops up at …" sentence is a lie.
//
// `lib/notification-tags.ts` owns the number, and `public/sw.js` collapses whatever does
// arrive late.
export const PUSH_OPTIONS = { TTL: PUSH_TTL_SECONDS, urgency: "high" as const };

/**
 * The deadline for one send, and the bounds of the whole batch.
 *
 * The unbounded version was measured, on this machine, against a push service that answers nothing:
 * **75.0 s per subscription** — the operating system's own TCP connect timeout, because the sender
 * passed no `timeout` and `https.request` has none. The sends were a sequential `for…of`, so the 34
 * subscriptions of a real install cost **42.5 minutes**, and `PUSH_TTL_SECONDS` is 300: Apple had
 * dropped every message before the loop reached the fifth device, so the work delivered nothing, and
 * the summary line in the log landed three quarters of an hour after the notice it describes
 * (`push 0/34` — the whole device list, all of it expired on the way).
 *
 * So the socket gets the library's own `timeout`, the promise gets `PUSH_SEND_TIMEOUT_MS` as a
 * deadline, and the batch gets `PUSH_SEND_BUDGET_MS`: a batch that has spent its budget stops, and
 * every subscription it never reached is counted as `skipped` — a device never asked is not a device
 * that refused, and the summary says which is which.
 */
export const PUSH_SEND_TIMEOUT_MS = 8_000;
export const PUSH_SEND_BUDGET_MS = 20_000;
export const PUSH_SEND_CONCURRENCY = 4;

/**
 * The options of one `sendNotification`, as data: the subject, the TTL, the urgency, the socket
 * timeout, and the proxy this process sends https through.
 *
 * The proxy is the load-bearing half. `web-push@3.6.7` speaks with Node's core `https.request`
 * (`node_modules/web-push/src/web-push-lib.js`), which in Node 24 ignores `HTTP(S)_PROXY` — measured:
 * `HTTP_PROXY=http://127.0.0.1:59999 node -e "http.get('http://example.com/')"` answers `http ok`,
 * i.e. it went direct. The app's Network proxy works as an undici `setGlobalDispatcher` plus those
 * same env vars, so ntfy (`fetch`) obeys the setting and web push never could: on a machine that
 * reaches the internet only through the proxy, every push was permanently dead while the ntfy row
 * worked. `web-push` takes a `proxy` option and builds an `HttpsProxyAgent` from it, so the setting
 * is handed over explicitly.
 */
export function pushSendOptions(
  vapidKeys: PushStateFile["vapidKeys"],
  proxyUrl: string | null,
  timeoutMs: number = PUSH_SEND_TIMEOUT_MS,
): Record<string, unknown> {
  return {
    vapidDetails: {
      subject: vapidSubject(),
      publicKey: vapidKeys.publicKey,
      privateKey: vapidKeys.privateKey,
    },
    TTL: PUSH_OPTIONS.TTL,
    urgency: PUSH_OPTIONS.urgency,
    timeout: timeoutMs,
    ...(proxyUrl ? { proxy: proxyUrl } : {}),
  };
}

/** The proxy web push should use, or null when this process sends https direct. */
export function pushProxyUrl(): string | null {
  return readEffectiveNetworkProxy().url;
}

/**
 * What one send did. Every subscription answers on its own, so "the push channel works" is a count
 * and not a boolean: a browser that was never subscribed, a phone whose pairing was revoked, and an
 * Apple endpoint that refused this server's VAPID key are three different news, and each one lands
 * as silence on the device. `announceRunEnd` logs the summary for every finished run.
 */
export interface PushDelivery {
  /** Subscriptions this send asked (0 means nobody is subscribed: the channel has no listener). */
  attempted: number;
  /** Subscriptions whose push service took the message. */
  sent: number;
  /** Subscriptions the push service told us to drop (404 / 410). */
  pruned: number;
  /**
   * Subscriptions the batch never reached, because its send budget ran out first. They are neither
   * sent nor refused: the notice is already older than its TTL, and asking them was always going to
   * be the 42-minute version of silence.
   */
  skipped: number;
  failures: { endpoint: string; statusCode?: number }[];
}
/** An endpoint as a log line: enough to point at a device, not a whole URL on every row. */
function shortEndpoint(endpoint: string): string {
  return endpoint.replace(/^https:\/\//, "").slice(0, 24);
}

function getDefaultEnvironment(): WebPushEnvironment {
  return {
    async send(subscription, payload, vapidKeys) {
      await webpush.sendNotification(
        { endpoint: subscription.endpoint, keys: subscription.keys },
        payload,
        pushSendOptions(vapidKeys, pushProxyUrl()),
      );
    },
    loadState() {
      const path = stateFilePath();
      if (!existsSync(path)) return null;
      try {
        return JSON.parse(readFileSync(path, "utf8")) as PushStateFile;
      } catch {
        return null;
      }
    },
    saveState(state) {
      const path = stateFilePath();
      mkdirSync(dirname(path), { recursive: true });
      writePrivateFileAtomicSync(path, JSON.stringify(state));
    },
    generateVapidKeys: () => webpush.generateVAPIDKeys(),
    isLoginAllowed: (login) => isTailscaleLoginAllowed(login),
    isRelayDevicePaired: (deviceId) => isRelayDevicePaired(deviceId),
    async listSessionNames() {
      const names = new Map<string, string>();
      try {
        for (const session of await SessionManager.listAll()) {
          if (session.name) names.set(session.id, session.name);
        }
      } catch {
        // Session list is best-effort; fall back to the generic title.
      }
      return names;
    },
  };
}

function pushStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return undefined;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : undefined;
}

/**
 * Locale lookup for push payloads. The browser reports its UI locale when it
 * subscribes; unknown locales fall back to English.
 */
export function localeText(locale: string, key: "sessionComplete" | "taskFinished"): string {
  if (locale === "zh-CN") {
    const message = zhCNLocale.messages[key === "sessionComplete" ? "i18n.sessionComplete" : "i18n.taskFinished"];
    if (message) return message;
  }
  const message = enLocale.messages[key === "sessionComplete" ? "i18n.sessionComplete" : "i18n.taskFinished"];
  return message ?? (key === "sessionComplete" ? "Session complete" : "Task finished.");
}

type PushLocale = "en" | "zh-CN" | "zh-TW";

const EVENT_TEXT: Record<PushLocale, {
  failedTitle: string;
  failedBody: string;
  attentionTitle: string;
  attentionBody: string;
  testTitle: string;
  testBody: string;
}> = {
  en: {
    failedTitle: "Run failed",
    failedBody: "The run stopped with an error.",
    attentionTitle: "Waiting for you",
    attentionBody: "A session is waiting for your answer.",
    testTitle: "Pi notifications are on",
    testBody: "This device will be told when a session finishes, fails, or needs you.",
  },
  "zh-CN": {
    failedTitle: "运行失败",
    failedBody: "本次运行因错误而停止。",
    attentionTitle: "等待你处理",
    attentionBody: "有会话在等你回复。",
    testTitle: "Pi 通知已开启",
    testBody: "会话完成、失败或需要你处理时，这台设备会收到通知。",
  },
  "zh-TW": {
    failedTitle: "執行失敗",
    failedBody: "本次執行因錯誤而停止。",
    attentionTitle: "等待你處理",
    attentionBody: "有工作階段在等你回覆。",
    testTitle: "Pi 通知已開啟",
    testBody: "工作階段完成、失敗或需要你處理時，這台裝置會收到通知。",
  },
};

function pushLocale(locale: string): PushLocale {
  return locale === "zh-CN" || locale === "zh-TW" ? locale : "en";
}

/** Keep error text and dialog titles to one short line on a lock screen. */
function shortDetail(detail: string | undefined): string {
  const line = (detail ?? "").replace(/\s+/g, " ").trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

/**
 * The finished-task format, in one place: the title is the session's name, the content is
 * the one spanned sentence (`safariNotify.summary`). This returns the parts a notification
 * may carry, or `null` when a run cannot be said in that format — a session with no name,
 * or a run with no span. The old fallbacks ("Session complete", "Task finished.") are the
 * wrong format: they cannot say which task ended or how long it took, so such a run
 * announces nothing on any channel.
 */
export function completionAnnouncement(
  sessionName: string | null | undefined,
  event: { startedAt?: number; endedAt?: number },
): { title: string; startedAt: number; endedAt: number } | null {
  const title = sessionName?.trim();
  if (!title) return null;
  const { startedAt, endedAt } = event;
  if (typeof startedAt !== "number" || typeof endedAt !== "number") return null;
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) return null;
  return { title, startedAt, endedAt };
}

/**
 * The completion body: the same sentence the app's other notifications carry, so a
 * phone and a desktop window say the same thing about one finished task, and the
 * session name is never repeated in the content. Without a span (an older build, a
 * run whose start the server never saw) it falls back to the short phrase — the
 * announcer refuses to send that (`completionAnnouncement`); the fallback stays so a
 * payload built by an older caller still reads as a sentence.
 */
function completionBody(locale: string, startedAt: number | undefined, endedAt: number | undefined): string {
  if (typeof startedAt !== "number" || typeof endedAt !== "number" || endedAt < startedAt) {
    return localeText(locale, "taskFinished");
  }
  const normalized = pushLocale(locale);
  // The sentence lives in the app's message plugins (Settings › General › Local browser
  // notification), so the phone and the desktop window read the same words.
  const plugin = getLocalePlugin(normalized);
  const template = plugin?.messages["safariNotify.summary"]
    ?? "The task lasted {duration}, started at {started}, and ended at {ended}. This notification pops up at {now}.";
  return formatCompletionSummary(template, { startedAt, endedAt, poppedAt: Date.now() }, normalized);
}

export function sessionPushPayload(
  sessionId: string,
  sessionName: string | undefined,
  event: SessionPushEvent,
  locale: string,
  sentAt: number = Date.now(),
): { title: string; body: string; url: string; tag: string; sentAt: number } {
  const url = `/?session=${encodeURIComponent(sessionId)}`;
  if (event.kind === "complete") {
    // The session's name is the title, and the content is only the run's sentence. A run
    // that cannot be said that way keeps the plain text below: `announceRunEnd` refuses to
    // send it (`completionAnnouncement`), so no channel shows the wrong format.
    const name = sessionName?.trim();
    const span = completionAnnouncement(sessionName, event);
    return {
      title: name || localeText(locale, "sessionComplete"),
      body: completionBody(locale, span?.startedAt, span?.endedAt),
      url,
      // One notification per session, replaced by the next finished task. The page's own
      // banner carries the same tag (lib/notification-tags.ts), so the pair is one banner
      // and the worker's "this push is the completion I already showed" rule can match it.
      tag: sessionNotificationTag(sessionId),
      sentAt,
    };
  }
  const text = EVENT_TEXT[pushLocale(locale)];
  const detail = shortDetail(event.detail);
  const label = event.kind === "failed" ? text.failedTitle : text.attentionTitle;
  return {
    title: sessionName ? `${label} · ${sessionName}` : label,
    body: detail || (event.kind === "failed" ? text.failedBody : text.attentionBody),
    url,
    // One notification per session: a newer state replaces the older one.
    tag: sessionNotificationTag(sessionId),
    sentAt,
  };
}

export function createWebPushNotifier(environment: WebPushEnvironment): WebPushNotifier {
  const state: PushStateFile = (() => {
    const loaded = environment.loadState();
    if (loaded?.vapidKeys?.publicKey && loaded.vapidKeys.privateKey) return loaded;
    return { vapidKeys: environment.generateVapidKeys(), subscriptions: [] };
  })();
  const saveState = () => {
    environment.saveState(state);
  };

  /**
   * Send one payload to every recipient, bounded in three places: one send, the batch, the fan-out.
   *
   * See `PUSH_SEND_TIMEOUT_MS` for the measurement that put the bounds here: with no socket timeout
   * and a sequential loop, a push service that answers nothing cost 75 s per device, 42.5 minutes for
   * a real 34-device install, and the 300 s TTL meant the loop spent the whole life of the notice on
   * its first four devices and delivered nothing.
   *
   * The deadline's one sharp edge: the send it loses must be caught. A rejected promise nobody holds
   * is an `uncaughtException` in this process, and this process serves the user's conversations.
   *
   * Gone subscriptions (404 / 410) are dropped; with `rethrow`, other failures reach the caller.
   * Every failure is named in the log first: a push that Apple refused (a stale VAPID key, a
   * subscription from an earlier install) is invisible on the phone, and a channel nobody can
   * inspect is a channel nobody can fix.
   */
  const sendAll = async (
    subscriptions: PushSubscriptionRecord[],
    payloadFor: (locale: string) => object,
    rethrow = false,
  ): Promise<PushDelivery> => {
    const timeoutMs = environment.sendTimeoutMs ?? PUSH_SEND_TIMEOUT_MS;
    const budgetMs = environment.sendBudgetMs ?? PUSH_SEND_BUDGET_MS;
    const concurrency = Math.max(1, Math.floor(environment.concurrency ?? PUSH_SEND_CONCURRENCY));
    const now = environment.now ?? (() => Date.now());
    const startedAt = now();
    const delivery: PushDelivery = {
      attempted: subscriptions.length, sent: 0, pruned: 0, skipped: 0, failures: [],
    };
    let pruned = false;
    let firstError: unknown = null;
    let stopped = false;
    let next = 0;

    const sendOne = async (subscription: PushSubscriptionRecord): Promise<void> => {
      const deadline = new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`the push service gave no answer in ${String(timeoutMs)}ms`)),
          timeoutMs,
        );
        // The timer must not be what keeps the process alive.
        timer.unref?.();
      });
      let send: Promise<void>;
      try {
        send = Promise.resolve(environment.send(subscription, JSON.stringify(payloadFor(subscription.locale)), state.vapidKeys));
      } catch (error) {
        send = Promise.reject(error);
      }
      void send.catch(() => undefined);
      try {
        await Promise.race([send, deadline]);
        delivery.sent += 1;
      } catch (error) {
        const statusCode = pushStatusCode(error);
        delivery.failures.push({ endpoint: subscription.endpoint, ...(statusCode === undefined ? {} : { statusCode }) });
        console.warn(
          `[pi-web] a web push did not reach ${shortEndpoint(subscription.endpoint)}`
          + `${subscription.login ? ` (login ${subscription.login})` : ""}`
          + `${subscription.relayDevice ? ` (relay device ${subscription.relayDevice})` : ""}`
          + `: ${statusCode === undefined ? (error instanceof Error ? error.message : String(error)) : `HTTP ${String(statusCode)}`}`,
        );
        if (statusCode === 404 || statusCode === 410) {
          state.subscriptions = state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint);
          delivery.pruned += 1;
          pruned = true;
        }
        // A caller that asked for the first failure (Settings' "Send Test Notice") gets it, and the
        // batch stops: one subscription, one answer.
        if (rethrow && !stopped) {
          firstError = error;
          stopped = true;
          next = subscriptions.length;
        }
      }
    };

    const worker = async (): Promise<void> => {
      for (;;) {
        if (next >= subscriptions.length || stopped) return;
        // The budget is asked before a send *starts*, never in its middle: a send that has begun is
        // worth finishing, because its own deadline bounds it. The first send of the batch is always
        // started, so a channel with one device is never silenced by arithmetic.
        if (next > 0 && now() - startedAt > budgetMs) return;
        const subscription = subscriptions[next];
        next += 1;
        await sendOne(subscription);
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, subscriptions.length) }, () => worker()));
      delivery.skipped = subscriptions.length - next;
    } finally {
      if (pruned) saveState();
    }
    if (rethrow && stopped) throw firstError;
    return delivery;
  };

  const deliverable = (subscription: PushSubscriptionRecord) =>
    (!subscription.login || (environment.isLoginAllowed?.(subscription.login) ?? false))
    && (!subscription.relayDevice || (environment.isRelayDevicePaired?.(subscription.relayDevice) ?? false));

  const notifySessionEvent = async (
    sessionId: string,
    event: SessionPushEvent,
    knownName?: string | null,
  ): Promise<PushDelivery> => {
    const recipients = state.subscriptions.filter(deliverable);
    if (recipients.length === 0) return { attempted: 0, sent: 0, pruned: 0, skipped: 0, failures: [] };
    const sessionName = knownName !== undefined
      ? knownName ?? undefined
      : (await environment.listSessionNames()).get(sessionId);
    return sendAll(recipients, (locale) => sessionPushPayload(sessionId, sessionName, event, locale));
  };

  return {
    getVapidPublicKey() {
      saveState();
      return state.vapidKeys.publicKey;
    },
    addSubscription(subscription) {
      state.subscriptions = [
        ...state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint),
        subscription,
      ];
      saveState();
    },
    removeSubscription(endpoint) {
      const before = state.subscriptions.length;
      state.subscriptions = state.subscriptions.filter((s) => s.endpoint !== endpoint);
      if (state.subscriptions.length === before) return false;
      saveState();
      return true;
    },
    hasSubscription(endpoint) {
      return state.subscriptions.some((s) => s.endpoint === endpoint);
    },
    notifySessionEvent,
    async notifyRun(payloadFor) {
      const recipients = state.subscriptions.filter(deliverable);
      if (recipients.length === 0) return { attempted: 0, sent: 0, pruned: 0, skipped: 0, failures: [] };
      // English is the floor the app's own translator falls back to: if it cannot say the notice,
      // there is no notice, and no subscription gets a payload assembled from a shrug.
      const floor = payloadFor("en");
      if (floor === null) return { attempted: 0, sent: 0, pruned: 0, skipped: 0, failures: [] };
      return sendAll(recipients, (locale) => {
        const payload = payloadFor(locale) ?? floor;
        return { ...payload, sentAt: payload.sentAt ?? Date.now() };
      });
    },
    async sendTest(endpoint) {
      const subscription = state.subscriptions.find((s) => s.endpoint === endpoint);
      if (!subscription || !deliverable(subscription)) return false;
      const text = EVENT_TEXT[pushLocale(subscription.locale)];
      await sendAll([subscription], () => ({ title: text.testTitle, body: text.testBody, url: "/", tag: "pi-push-test" }), true);
      return true;
    },
  };
}

declare global {
  var __piWebPushNotifier: Promise<WebPushNotifier> | undefined;
}

function getNotifier(): Promise<WebPushNotifier> {
  if (!globalThis.__piWebPushNotifier) {
    globalThis.__piWebPushNotifier = Promise.resolve().then(() => createWebPushNotifier(getDefaultEnvironment()));
  }
  return globalThis.__piWebPushNotifier;
}

export function getVapidPublicKey(): Promise<string> {
  return getNotifier().then((notifier) => notifier.getVapidPublicKey());
}

export function addSubscription(subscription: PushSubscriptionRecord): Promise<void> {
  return getNotifier().then((notifier) => notifier.addSubscription(subscription));
}

export async function notifySessionEvent(
  sessionId: string,
  event: SessionPushEvent,
  sessionName?: string | null,
): Promise<PushDelivery> {
  const notifier = await getNotifier();
  return notifier.notifySessionEvent(sessionId, event, sessionName);
}
/**
 * Push one scheduled run's notice. The scheduler's own process calls this (with ntfy and the Mac's
 * Notification Center) so a run that fires with no web server and no page open still tells the
 * user, on the channels that need no page.
 */
export function notifyScheduledRun(payloadFor: (locale: string) => RunPushPayload | null): Promise<PushDelivery> {
  return getNotifier().then((notifier) => notifier.notifyRun(payloadFor));
}

export function removeSubscription(endpoint: string): Promise<boolean> {
  return getNotifier().then((notifier) => notifier.removeSubscription(endpoint));
}

export function hasSubscription(endpoint: string): Promise<boolean> {
  return getNotifier().then((notifier) => notifier.hasSubscription(endpoint));
}

export function sendTestPush(endpoint: string): Promise<boolean> {
  return getNotifier().then((notifier) => notifier.sendTest(endpoint));
}
