import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./web-push.ts");
}

const {
  createWebPushNotifier, localeText, pushSendOptions, pushFailureCause,
  PUSH_SEND_TIMEOUT_MS, PUSH_SEND_BUDGET_MS, PUSH_SEND_CONCURRENCY,
  PUSH_MAX_FAIL_STREAK, PUSH_MAX_SUBSCRIPTIONS,
} = await loadSubject();
const { sessionNotificationTag, PUSH_TTL_SECONDS } = await (await import("jiti")).createJiti(import.meta.url).import("./notification-tags.ts");

function makeEnvironment({
  initialState = null,
  sessionNames = new Map([["session-1", "My session"]]),
  errorFor = () => null,
  envOverrides = {},
} = {}) {
  let state = initialState;
  let saved = null;
  const sent = [];

  const env = {
    send: async (subscription, payload, vapidKeys) => {
      sent.push({ subscription, payload, vapidKeys });
      const error = errorFor(subscription);
      if (error) throw error;
    },
    loadState: () => state,
    saveState: (s) => { saved = s; },
    generateVapidKeys: () => ({ publicKey: "pub-key", privateKey: "priv-key" }),
    listSessionNames: async () => sessionNames,
    // A test's own transport, clock, deadline, budget or fan-out.
    ...envOverrides,
  };

  return {
    notifier: createWebPushNotifier(env),
    sent,
    getSaved: () => saved,
  };
}

const SUB_EN = {
  endpoint: "https://push.example.com/en",
  keys: { p256dh: "p256dh-en", auth: "auth-en" },
  locale: "en",
};
const SUB_ZH = {
  endpoint: "https://push.example.com/zh",
  keys: { p256dh: "p256dh-zh", auth: "auth-zh" },
  locale: "zh-CN",
};

/** A payload without its send stamp, for the assertions that compare the visible fields. */
function payloadFields(entry) {
  const { sentAt, ...fields } = JSON.parse(entry.payload);
  assert.equal(typeof sentAt, "number");
  return fields;
}

test("generates and persists VAPID keys when no state exists", () => {
  const { notifier, getSaved } = makeEnvironment();

  assert.equal(notifier.getVapidPublicKey(), "pub-key");
  assert.deepEqual(getSaved(), {
    vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" },
    subscriptions: [],
  });
});

test("reuses persisted VAPID keys", () => {
  const { notifier } = makeEnvironment({
    initialState: {
      vapidKeys: { publicKey: "persisted-pub", privateKey: "persisted-priv" },
      subscriptions: [],
    },
  });

  assert.equal(notifier.getVapidPublicKey(), "persisted-pub");
});

test("addSubscription upserts by endpoint and persists", () => {
  const { notifier, getSaved } = makeEnvironment();

  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);
  notifier.addSubscription({ ...SUB_EN, locale: "zh-CN" });

  const saved = getSaved();
  assert.equal(saved.subscriptions.length, 2);
  const updated = saved.subscriptions.find((s) => s.endpoint === SUB_EN.endpoint);
  assert.equal(updated.locale, "zh-CN");
});

test("addSubscription persists even after getVapidPublicKey already saved", () => {
  const { notifier, getSaved } = makeEnvironment();

  notifier.getVapidPublicKey(); // first save
  notifier.addSubscription(SUB_EN);

  assert.equal(getSaved().subscriptions.length, 1);
});

test("a completion reaches every subscription in its own language", async () => {
  const { notifier, sent } = makeEnvironment();
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);

  const startedAt = Date.parse("2026-01-27T08:13:02.000Z");
  const endedAt = Date.parse("2026-01-27T08:14:51.000Z");
  await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt, endedAt });

  assert.equal(sent.length, 2);
  const en = sent.find((s) => s.subscription.endpoint === SUB_EN.endpoint);
  const zh = sent.find((s) => s.subscription.endpoint === SUB_ZH.endpoint);
  // The name comes from the session scan for a caller that has none, and the content is the
  // run's sentence in the language the device subscribed with.
  assert.equal(payloadFields(en).title, "My session", "the title is the session's name");
  assert.match(payloadFields(en).body, /^The task lasted 0h1m49s, started at \d\d:\d\d:\d\d, and ended at \d\d:\d\d:\d\d\. This notification pops up at \d\d:\d\d:\d\d\.$/);
  assert.equal(payloadFields(zh).title, "My session");
  assert.match(payloadFields(zh).body, /^任务历时 0h1m49s，开始于 /);
  assert.equal(payloadFields(en).url, "/?session=session-1");
  assert.equal(payloadFields(en).tag, "pi-session-complete:session-1");
  assert.equal(typeof JSON.parse(en.payload).sentAt, "number", "the payload says when it was sent, so the worker can tell a late delivery from a finished task");
});

test("a completion with a span says the sentence, in the subscriber's language", async () => {
  const { notifier, sent } = makeEnvironment();
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);

  const startedAt = Date.parse("2026-01-27T08:13:02.000Z");
  const endedAt = Date.parse("2026-01-27T08:14:51.000Z");
  await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt, endedAt });

  const en = JSON.parse(sent.find((s) => s.subscription.endpoint === SUB_EN.endpoint).payload);
  const zh = JSON.parse(sent.find((s) => s.subscription.endpoint === SUB_ZH.endpoint).payload);
  // The session name is the title, and the content is only the run's sentence: the name
  // is not repeated inside it, on any channel.
  assert.equal(en.title, "My session");
  assert.match(en.body, /^The task lasted 0h1m49s, started at \d\d:\d\d:\d\d, and ended at \d\d:\d\d:\d\d\. This notification pops up at \d\d:\d\d:\d\d\.$/);
  assert.ok(!en.body.includes("My session"), "the content repeats nothing");
  assert.equal(zh.title, "My session");
  assert.match(zh.body, /^任务历时 0h1m49s，开始于 \d\d:\d\d:\d\d，结束于 \d\d:\d\d:\d\d。此通知在 \d\d:\d\d:\d\d 弹出。$/);
});

test("notifySessionEvent prunes subscriptions dropped by the push service", async () => {
  const { notifier, sent, getSaved } = makeEnvironment({
    errorFor: (subscription) => subscription.endpoint === SUB_ZH.endpoint ? { statusCode: 410 } : null,
  });
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);

  await notifier.notifySessionEvent("session-1", {
    kind: "complete",
    startedAt: Date.parse("2026-01-27T08:13:02.000Z"),
    endedAt: Date.parse("2026-01-27T08:14:51.000Z"),
  });

  assert.equal(sent.length, 2);
  const saved = getSaved();
  assert.deepEqual(saved.subscriptions.map((s) => s.endpoint), [SUB_EN.endpoint]);
});

test("localeText falls back to English for unknown locales", () => {
  assert.equal(localeText("zh-CN", "taskFinished"), "任务已完成。");
  assert.equal(localeText("ja", "taskFinished"), "Task finished.");
  assert.equal(localeText("en", "sessionComplete"), "Session complete");
});

test("push asks for immediate delivery and expires while the news is still news", async () => {
  const { PUSH_OPTIONS } = await loadSubject();

  // iOS may defer non-high-urgency pushes to an arbitrary later window.
  assert.equal(PUSH_OPTIONS.urgency, "high");
  // RFC 8030: a push service stores a message for at least its TTL while the subscriber
  // cannot be reached, then delivers the stored pile. The four-week TTL this carried made
  // a phone that had been offline receive every task of the past week at once — the report
  // is "a lot of notifications with nothing running". A completion notice is worth minutes.
  assert.equal(PUSH_OPTIONS.TTL, PUSH_TTL_SECONDS);
  assert.ok(PUSH_OPTIONS.TTL <= 15 * 60, `TTL ${PUSH_OPTIONS.TTL}s is short enough to drop a stale notice`);
});

test("the payload carries sentAt, and the tag is the shared one", async () => {
  const { sessionPushPayload } = await loadSubject();
  const payload = sessionPushPayload("s-1", "Work", { kind: "complete" }, "en", 1_700_000_000_000);
  assert.equal(payload.sentAt, 1_700_000_000_000);
  assert.equal(payload.tag, sessionNotificationTag("s-1"),
    "the payload and the service worker share a tag, so one finished task is one notification (#1515)");
});

test("the finished-task format is the session's name and a span, or there is nothing to send", async () => {
  // The rule behind pic3–pic7: a notification that says "Session complete" / "Task
  // finished." cannot name its task, so announceRunEnd must not send it on any channel.
  const { completionAnnouncement, sessionPushPayload } = await loadSubject();
  const started = Date.parse("2026-01-27T08:00:00.000Z");
  const ended = started + 65_000;
  assert.deepEqual(completionAnnouncement("Work", { startedAt: started, endedAt: ended }),
    { title: "Work", startedAt: started, endedAt: ended });
  assert.equal(completionAnnouncement("  Fix the parser  \n", { startedAt: started, endedAt: ended }).title, "Fix the parser",
    "the title is the name as written, trimmed");
  for (const name of [null, undefined, "   "]) {
    assert.equal(completionAnnouncement(name, { startedAt: started, endedAt: ended }), null, `${JSON.stringify(name)}: no title`);
  }
  for (const event of [{}, { startedAt: started }, { endedAt: ended }, { startedAt: ended, endedAt: started }, { startedAt: NaN, endedAt: ended }]) {
    assert.equal(completionAnnouncement("Work", event), null, `${JSON.stringify(event)}: no span, no sentence`);
  }
  // The payload builder stays tolerant — it never throws, so an old caller still gets a
  // readable pair. Only announceRunEnd decides to send, and it refuses these.
  const nameless = sessionPushPayload("s-1", undefined, { kind: "complete", startedAt: started, endedAt: ended }, "en", ended);
  assert.equal(nameless.title, "Session complete");
  const numberless = sessionPushPayload("s-1", "Work", { kind: "complete" }, "en", ended);
  assert.equal(numberless.body, "Task finished.");
});

test("vapidSubject defaults to a valid https URL, not mailto:localhost", async () => {
  const { vapidSubject } = await loadSubject();
  const subject = vapidSubject();
  assert.doesNotMatch(subject, /@localhost$/);
  assert.ok(subject.startsWith("https://") || subject.startsWith("mailto:"), subject);
});

test("failed and waiting pushes name the session and carry a short detail", async () => {
  const { notifier, sent } = makeEnvironment();
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription({ ...SUB_ZH, locale: "zh-TW", endpoint: "https://push.example.com/tw" });

  await notifier.notifySessionEvent("session-1", { kind: "failed", detail: `429\n${"x".repeat(300)}` });
  const [en, tw] = sent.map((entry) => JSON.parse(entry.payload));
  assert.equal(en.title, "Run failed · My session");
  assert.ok(en.body.startsWith("429 x"));
  assert.ok(en.body.length <= 140);
  assert.equal(tw.title, "執行失敗 · My session");
  assert.equal(en.url, "/?session=session-1");
  assert.equal(en.tag, "pi-session-complete:session-1", "a newer state replaces the older notification");

  sent.length = 0;
  await notifier.notifySessionEvent("other", { kind: "attention", detail: "" });
  assert.equal(JSON.parse(sent[0].payload).title, "Waiting for you");
  assert.equal(JSON.parse(sent[0].payload).body, "A session is waiting for your answer.");
});

test("sendTest reaches only the asking device; removeSubscription stops pushes", async () => {
  const { notifier, sent } = makeEnvironment();
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);

  assert.equal(await notifier.sendTest(SUB_ZH.endpoint), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subscription.endpoint, SUB_ZH.endpoint);
  assert.equal(JSON.parse(sent[0].payload).title, "Pi 通知已开启");
  assert.equal(await notifier.sendTest("https://push.example.com/unknown"), false);

  assert.equal(notifier.removeSubscription(SUB_ZH.endpoint), true);
  assert.equal(notifier.hasSubscription(SUB_ZH.endpoint), false);
  sent.length = 0;
  await notifier.notifySessionEvent("session-1", {
    kind: "complete",
    startedAt: Date.parse("2026-01-27T08:13:02.000Z"),
    endedAt: Date.parse("2026-01-27T08:14:51.000Z"),
  });
  assert.deepEqual(sent.map((entry) => entry.subscription.endpoint), [SUB_EN.endpoint]);
});

test("sendTest surfaces a delivery error instead of swallowing it", async () => {
  const { notifier } = makeEnvironment({ errorFor: () => Object.assign(new Error("403 BadJwtToken"), { statusCode: 403 }) });
  notifier.addSubscription(SUB_EN);
  await assert.rejects(notifier.sendTest(SUB_EN.endpoint), /BadJwtToken/);
});

test("a caller-supplied session name skips the session scan", async () => {
  let scans = 0;
  const sent = [];
  const env = {
    send: async (subscription, payload) => { sent.push({ subscription, payload }); },
    loadState: () => null,
    saveState: () => {},
    generateVapidKeys: () => ({ publicKey: "p", privateKey: "k" }),
    listSessionNames: async () => { scans += 1; return new Map([["s", "Listed"]]); },
  };
  const counted = createWebPushNotifier(env);
  counted.addSubscription(SUB_EN);
  await counted.notifySessionEvent("s", { kind: "complete" }, "Live name");
  await counted.notifySessionEvent("s", { kind: "attention" }, null);
  assert.equal(scans, 0);
  assert.equal(JSON.parse(sent[0].payload).title, "Live name");
  assert.equal(JSON.parse(sent[1].payload).title, "Waiting for you", "null means untitled");
  await counted.notifySessionEvent("s", { kind: "complete" });
  assert.equal(scans, 1, "omitted, it falls back to the scan");
});

test("a phone's subscription stops receiving once its login is no longer let in", async () => {
  let allowed = new Set(["me@example.com"]);
  const sent = [];
  const notifier = createWebPushNotifier({
    send: async (subscription) => { sent.push(subscription.endpoint); },
    loadState: () => null,
    saveState: () => {},
    generateVapidKeys: () => ({ publicKey: "p", privateKey: "k" }),
    listSessionNames: async () => new Map(),
    isLoginAllowed: (login) => allowed.has(login),
  });
  notifier.addSubscription({ ...SUB_EN, endpoint: "https://push.example.com/desk" });
  notifier.addSubscription({ ...SUB_EN, endpoint: "https://push.example.com/phone", login: "me@example.com" });

  await notifier.notifySessionEvent("s", { kind: "complete" }, null);
  assert.deepEqual(sent.sort(), ["https://push.example.com/desk", "https://push.example.com/phone"]);

  allowed = new Set();
  sent.length = 0;
  await notifier.notifySessionEvent("s", { kind: "complete" }, null);
  assert.deepEqual(sent, ["https://push.example.com/desk"], "this computer's own browser keeps getting them");
  assert.equal(await notifier.sendTest("https://push.example.com/phone"), false);
});

test("a relay phone's subscription stops once the device is revoked", async () => {
  let paired = new Set(["dev-1"]);
  const sent = [];
  const notifier = createWebPushNotifier({
    send: async (subscription) => { sent.push(subscription.endpoint); },
    loadState: () => null,
    saveState: () => {},
    generateVapidKeys: () => ({ publicKey: "p", privateKey: "k" }),
    listSessionNames: async () => new Map(),
    isRelayDevicePaired: (id) => paired.has(id),
  });
  notifier.addSubscription({ ...SUB_EN, endpoint: "https://push.example.com/relay-phone", relayDevice: "dev-1" });
  await notifier.notifySessionEvent("s", { kind: "complete" }, null);
  assert.deepEqual(sent, ["https://push.example.com/relay-phone"]);
  paired = new Set();
  sent.length = 0;
  await notifier.notifySessionEvent("s", { kind: "complete" }, null);
  assert.deepEqual(sent, []);
});

test("a send answers for every subscription, so a silent browser is a fact and not a theory", async () => {
  // The old shape returned `void`, and `announceRunEnd` reported the push channel as sent whatever
  // the push service answered: a Safari that was refused (a stale VAPID key, a subscription from an
  // earlier install) and a Safari that buzzed were the same `true`. The summary is what lets the
  // announcer log "1/2 devices" and name the endpoint that refused.
  const warns = [];
  const original = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  try {
    const { notifier } = makeEnvironment({
      initialState: {
        vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" },
        subscriptions: [SUB_EN, SUB_ZH],
      },
      errorFor: (subscription) => (subscription.endpoint === SUB_ZH.endpoint ? { statusCode: 403 } : null),
    });
    const delivery = await notifier.notifySessionEvent(
      "session-1",
      { kind: "complete", startedAt: 1_000, endedAt: 20_000 },
      "My session",
    );
    assert.deepEqual(
      { attempted: delivery.attempted, sent: delivery.sent, pruned: delivery.pruned },
      { attempted: 2, sent: 1, pruned: 0 },
    );
    assert.deepEqual(delivery.failures, [{ endpoint: SUB_ZH.endpoint, statusCode: 403 }]);
    assert.ok(
      warns.some((line) => line.includes("a web push did not reach push.example.com/zh") && line.includes("HTTP 403")),
      `the refusal is named in the log: ${JSON.stringify(warns)}`,
    );
  } finally {
    console.warn = original;
  }
});

test("a transport failure has no fabricated HTTP status code", async () => {
  const { notifier } = makeEnvironment({ errorFor: () => new Error("getaddrinfo ENOTFOUND push.example.com") });
  notifier.addSubscription(SUB_EN);
  const delivery = await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session");
  assert.equal(delivery.failures.length, 1);
  assert.equal(delivery.failures[0].endpoint, SUB_EN.endpoint);
  assert.equal("statusCode" in delivery.failures[0], false);
});

test("nobody subscribed is zero devices, not a delivered notification", async () => {
  const { notifier } = makeEnvironment({
    initialState: { vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: [] },
  });
  assert.deepEqual(
    await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session"),
    { attempted: 0, sent: 0, pruned: 0, skipped: 0, droppedStreak: 0, droppedCap: 0, failures: [] },
  );
});

test("the send carries a socket timeout, the TTL, and the proxy this process sends https through", () => {
  // Two facts the transport shipped without: no `timeout` (so a push service that answers nothing
  // costs the operating system's connect timeout — measured 75.0 s per device), and no proxy, while
  // `web-push` speaks with Node's core `https.request`, which in Node 24 ignores HTTP(S)_PROXY. The
  // app's Network proxy is an undici dispatcher plus those env vars, so ntfy obeyed it and push
  // never could. Both are options of the request, so they are asserted here as data.
  const options = pushSendOptions({ publicKey: "pub-key", privateKey: "priv-key" }, null);
  assert.equal(options.timeout, PUSH_SEND_TIMEOUT_MS);
  assert.equal(options.TTL, PUSH_TTL_SECONDS);
  assert.equal(options.urgency, "high");
  assert.equal("proxy" in options, false, "a direct process passes no proxy");
  assert.equal(options.vapidDetails.publicKey, "pub-key");

  assert.equal(pushSendOptions({ publicKey: "pub-key", privateKey: "priv-key" }, "http://127.0.0.1:8080").proxy, "http://127.0.0.1:8080");

  // `web-push` throws on an option it does not know, so an invented key would fail every send at
  // runtime: the accepted set is pinned here, not discovered by a phone that never buzzed.
  const accepted = ["headers", "gcmAPIKey", "vapidDetails", "TTL", "contentEncoding", "urgency", "topic", "proxy", "agent", "timeout"];
  for (const key of Object.keys(pushSendOptions({ publicKey: "k", privateKey: "k" }, "http://proxy:1"))) {
    assert.ok(accepted.includes(key), `web-push accepts ${key}`);
  }
});

test("a push service that answers nothing is cut at the deadline, not at the operating system's 75 seconds", async () => {
  const warns = [];
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  const originalWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(" ")); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const { notifier } = makeEnvironment({
      initialState: { vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: [SUB_EN] },
      envOverrides: {
        send: () => new Promise(() => undefined),
        sendTimeoutMs: 25,
      },
    });
    const started = Date.now();
    const delivery = await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session");
    const elapsed = Date.now() - started;

    assert.equal(delivery.sent, 0);
    assert.deepEqual(delivery.failures.map((f) => f.endpoint), [SUB_EN.endpoint]);
    assert.ok(elapsed < 5_000, `the send is cut at its deadline, not at the connect timeout (${String(elapsed)}ms)`);
    assert.ok(
      warns.some((line) => line.includes("a web push did not reach push.example.com/en") && line.includes("no answer in 25ms")),
      `the deadline is named in the log: ${JSON.stringify(warns)}`,
    );

    // The deadline abandons the send's promise; a rejection nobody holds is an uncaughtException in
    // the process that serves the user's conversations.
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(unhandled, [], "the losing promise is caught");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    console.warn = originalWarn;
  }
});

test("a batch that runs out of send budget stops, and the devices it never asked are counted, not called failures", async () => {
  // The 42-minute shape, in miniature: 34 devices, each costing a full timeout, in a loop that
  // never ends, for a notice whose TTL is 300 s. The budget stops it, and the devices the batch
  // never reached are `skipped` — "never asked" is not "refused", and the log says which.
  const subs = Array.from({ length: 10 }, (_unused, index) => ({
    endpoint: `https://push.example.com/d${String(index)}`,
    keys: { p256dh: `p256dh-${String(index)}`, auth: `auth-${String(index)}` },
    locale: "en",
  }));
  let clock = 0;
  const asked = [];
  const env = {
    send: async (subscription) => { asked.push(subscription.endpoint); clock += 100; },
    loadState: () => ({ vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: subs }),
    saveState: () => undefined,
    generateVapidKeys: () => ({ publicKey: "pub-key", privateKey: "priv-key" }),
    listSessionNames: async () => new Map([["session-1", "My session"]]),
    sendTimeoutMs: 1_000,
    sendBudgetMs: 300,
    concurrency: 1,
    now: () => clock,
  };

  const delivery = await createWebPushNotifier(env).notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session");

  assert.equal(delivery.attempted, 10);
  assert.equal(delivery.sent, 4, "the sends that started inside the budget");
  assert.equal(delivery.skipped, 6, "the rest are never asked");
  assert.equal(delivery.failures.length, 0, "a device never asked refused nothing");
  assert.deepEqual(asked, subs.slice(0, 4).map((s) => s.endpoint));
});

test("the fan-out is bounded, so a big device list does not open one connection per device", async () => {
  const subs = Array.from({ length: 10 }, (_unused, index) => ({
    endpoint: `https://push.example.com/d${String(index)}`,
    keys: { p256dh: `p256dh-${String(index)}`, auth: `auth-${String(index)}` },
    locale: "en",
  }));
  let inFlight = 0;
  let peak = 0;
  const { notifier } = makeEnvironment({
    initialState: { vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: subs },
    envOverrides: {
      send: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
      },
    },
  });

  const delivery = await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session");

  assert.equal(delivery.sent, 10, "every device is reached");
  assert.equal(delivery.skipped, 0);
  assert.ok(peak <= PUSH_SEND_CONCURRENCY, `at most ${String(PUSH_SEND_CONCURRENCY)} sends in flight (peak ${String(peak)})`);
  assert.ok(peak > 1, `the healthy path is not one-at-a-time (peak ${String(peak)})`);
});

// ---- Fan-out accounting (2026-12-15): recency order, the ledger, the streak prune, the
// store cap, and the audit tail. The measured shape: 37 Safari subscriptions from years of
// installs, the newest device last, the dead head burning the batch budget, and every
// socket-layer failure logged with an empty tail. ----

function ledgerSub(index, extra = {}) {
  return {
    endpoint: `https://push.example.com/d${String(index)}`,
    keys: { p256dh: `p256dh-${String(index)}`, auth: `auth-${String(index)}` },
    locale: "en",
    ...extra,
  };
}

test("a batch asks the subscriptions that answer first, so the send budget belongs to the live devices", async () => {
  // The store appends, so the device that installed last is the last one in the array — exactly
  // the one a short budget stops reaching first when the dead head is slow. Recency reorders.
  const subs = [
    ledgerSub(0, { addedAt: 10, lastSuccessAt: 50 }),
    ledgerSub(1, { addedAt: 20, lastSuccessAt: 90 }),
    ledgerSub(2, { addedAt: 30 }),
  ];
  let clock = 0;
  const asked = [];
  const env = {
    send: async (subscription) => { asked.push(subscription.endpoint); clock += 100; },
    loadState: () => ({ vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: subs }),
    saveState: () => undefined,
    generateVapidKeys: () => ({ publicKey: "pub-key", privateKey: "priv-key" }),
    listSessionNames: async () => new Map([["session-1", "My session"]]),
    sendTimeoutMs: 1_000,
    sendBudgetMs: 5_000,
    concurrency: 1,
    now: () => clock,
  };
  await createWebPushNotifier(env).notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session");
  assert.deepEqual(asked, [subs[1].endpoint, subs[0].endpoint, subs[2].endpoint]);
});

test("the ledger stamps every send, and the streak cap drops a socket-layer dead subscription on a batch that proved the network is up", async () => {
  const dead = ledgerSub(0, { addedAt: 10 });
  const live = ledgerSub(1, { addedAt: 10 });
  dead.failStreak = PUSH_MAX_FAIL_STREAK - 1;
  const { notifier, getSaved } = makeEnvironment({
    initialState: { vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: [dead, live] },
    errorFor: (subscription) => (subscription.endpoint === dead.endpoint ? new Error("read ECONNRESET") : null),
  });
  const delivery = await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session");
  assert.equal(delivery.sent, 1);
  assert.equal(delivery.droppedStreak, 1, "the streak reaches the cap on a batch that sent, so the dead endpoint leaves");
  const saved = getSaved();
  assert.deepEqual(saved.subscriptions.map((s) => s.endpoint), [live.endpoint]);
  assert.equal(saved.subscriptions[0].failStreak, 0, "a success resets the streak");
  assert.equal(typeof saved.subscriptions[0].lastSuccessAt, "number");
});

test("a batch in which every send fails is the machine's network, not 37 dead phones: nothing is dropped", async () => {
  const a = ledgerSub(0, { addedAt: 10, failStreak: PUSH_MAX_FAIL_STREAK });
  const b = ledgerSub(1, { addedAt: 10, failStreak: PUSH_MAX_FAIL_STREAK });
  const { notifier } = makeEnvironment({
    initialState: { vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: [a, b] },
    errorFor: () => new Error("getaddrinfo ENOTFOUND web.push.apple.com"),
  });
  const delivery = await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session");
  assert.equal(delivery.sent, 0);
  assert.equal(delivery.droppedStreak, 0, "an outage that reaches no device deletes no subscription");
});

test("the store is capped, and the subscriptions bound to a login or a pairing are never evicted", async () => {
  const quiet = Array.from({ length: PUSH_MAX_SUBSCRIPTIONS + 1 }, (_unused, index) =>
    ledgerSub(index, { addedAt: index + 1, lastSuccessAt: index + 1 }));
  const bound = ledgerSub(999, { endpoint: "https://push.example.com/bound", keys: { p256dh: "p", auth: "a" }, login: "phone@example.com", addedAt: 1, lastSuccessAt: 1 });
  const quietEndpoints = new Set(quiet.map((s) => s.endpoint));
  const { notifier, getSaved } = makeEnvironment({
    initialState: { vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: [...quiet, bound] },
    // The login-bound subscription is deliverable (its pairing is live) and the quiet ones
    // fail — one success, so the batch proves the network and the cap does its arithmetic on
    // subscriptions whose recency is still the ledger's, not this batch's.
    errorFor: (subscription) => (quietEndpoints.has(subscription.endpoint) ? new Error("read ECONNRESET") : null),
    envOverrides: { isLoginAllowed: () => true },
  });
  const delivery = await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session");
  assert.equal(delivery.attempted, quiet.length + 1, "every device was asked before the cap is applied");
  assert.equal(delivery.droppedStreak, 0, "one failure is not yet the streak cap");
  const saved = getSaved().subscriptions;
  assert.equal(saved.length, PUSH_MAX_SUBSCRIPTIONS);
  assert.ok(saved.some((s) => s.endpoint === bound.endpoint), "the login-bound subscription outlives the cap");
  assert.ok(!saved.some((s) => s.endpoint === quiet[0].endpoint), "the quietest unprotected subscription left");
  assert.ok(!saved.some((s) => s.endpoint === quiet[1].endpoint), "and the second quietest");
});

test("the audit line never ends in a bare colon: an empty-message socket failure is named by code, and the last resort names the shape", async () => {
  const withCode = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  assert.equal(pushFailureCause(withCode), "read ECONNRESET (ECONNRESET)");
  assert.match(pushFailureCause(new Error("")), /with no message/);
  assert.equal(pushFailureCause({ code: "ECONNRESET" }), "socket ECONNRESET");
  assert.match(pushFailureCause({}), /with no message/);

  const warns = [];
  const original = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  try {
    const { notifier } = makeEnvironment({ errorFor: () => ({ code: "ECONNRESET" }) });
    notifier.addSubscription(SUB_EN);
    const delivery = await notifier.notifySessionEvent("session-1", { kind: "complete", startedAt: 1_000, endedAt: 20_000 }, "My session");
    assert.deepEqual(delivery.failures, [{ endpoint: SUB_EN.endpoint, code: "ECONNRESET" }]);
    assert.ok(
      warns.some((line) => line.includes("a web push did not reach push.example.com/en: socket ECONNRESET")),
      `the transport failure names its socket code: ${JSON.stringify(warns)}`,
    );
  } finally {
    console.warn = original;
  }
});

test("one browser owns one subscription: its older endpoint leaves, and pairing-bound rows are never replaced", () => {
  const { notifier, getSaved } = makeEnvironment();
  notifier.addSubscription({ ...SUB_EN, deviceId: "dev-1" });
  notifier.addSubscription({ ...SUB_ZH, deviceId: "dev-1" });
  assert.equal(getSaved().subscriptions.length, 1, "the same device's second endpoint replaced the first");
  notifier.addSubscription({
    endpoint: "https://push.example.com/phone",
    keys: { p256dh: "p256dh-phone", auth: "auth-phone" },
    locale: "en",
    deviceId: "dev-1",
    login: "phone@example.com",
  });
  const saved = getSaved().subscriptions;
  assert.equal(saved.length, 2, "a login-bound subscription is not collateral of the browser's own churn");
  assert.ok(saved.every((s) => typeof s.addedAt === "number"), "every record carries its register date");
});

test("a revoked relay device's push subscriptions leave the store", () => {
  const relay = ledgerSub(7, { endpoint: "https://push.example.com/relay", keys: { p256dh: "p", auth: "a" }, relayDevice: "r-1" });
  const { notifier, getSaved } = makeEnvironment({
    initialState: { vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: [relay, SUB_EN] },
  });
  assert.equal(notifier.removeSubscriptionsForRelayDevice("r-1"), 1);
  assert.deepEqual(getSaved().subscriptions.map((s) => s.endpoint), [SUB_EN.endpoint]);
  assert.equal(notifier.removeSubscriptionsForRelayDevice("r-1"), 0, "a second revoke says so without pretending to delete");
});

test("a legacy state file gains the register date at load and is persisted once", () => {
  const legacy = {
    vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" },
    subscriptions: [{ endpoint: "https://push.example.com/legacy", keys: { p256dh: "p", auth: "a" }, locale: "en" }],
  };
  const { getSaved } = makeEnvironment({ initialState: legacy });
  const saved = getSaved();
  assert.equal(typeof saved.subscriptions[0].addedAt, "number");
});

test("the fan-out bounds are pinned: a healthy round trip fits the budget, and the budget ends well inside the push TTL", () => {
  assert.equal(PUSH_SEND_TIMEOUT_MS, 5_000);
  assert.equal(PUSH_SEND_BUDGET_MS, 45_000);
  assert.ok(PUSH_SEND_BUDGET_MS < PUSH_TTL_SECONDS * 1000, "the batch finishes while the notice is still news");
  assert.ok(PUSH_MAX_FAIL_STREAK >= 3, "one bad network moment is not an execution");
  assert.ok(PUSH_MAX_SUBSCRIPTIONS >= 32, "a real install's device list fits before eviction starts");
});
