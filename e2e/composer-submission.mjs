import { createServer } from "node:http";
import { mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { execSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";

/**
 * Composer submission transition — browser evidence harness.
 *
 * Submits a multiline prompt from an EXPANDED composer on the new-session page (and, with
 * SCENARIO=existing, in an existing session), records every animation frame of the transition
 * (composer box, welcome, prompt row, live WAAPI animations, scroll position), the network
 * order, and a CDP screencast, then prints a milestone timeline.
 *
 * Env:
 *   SCENARIO=new|existing|reload-fold|reload-entrance   (default new)
 *   NEW_SESSION_DELAY_MS   delay injected on POST /api/agent/new (default 0)
 *   MODEL_THINK_MS         mock model first-token delay (default 250)
 *   PROMPT_MARK            the marker text inside the prompt (default E2E-SUBMIT-42)
 *   FRAMES_DIR             where to write screencast frames (default test-results/e2e-submission-frames)
 *   REPORT_JSON            report file (default test-results/e2e-submission-report.json)
 */

const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:30141";
const SCENARIO = process.env.SCENARIO ?? "new";
const NEW_SESSION_DELAY_MS = Number(process.env.NEW_SESSION_DELAY_MS ?? "0");
const MODEL_THINK_MS = Number(process.env.MODEL_THINK_MS ?? "250");
// Pad the echo reply so a follow run has a scrollable transcript.
const MODEL_REPLY_WORDS = Number(process.env.MODEL_REPLY_WORDS ?? "0");
// Spread the reply words over this many ms so a follow run has a long live-stream tail.
const MODEL_STREAM_MS = Number(process.env.MODEL_STREAM_MS ?? "0");
const PROMPT_MARK = process.env.PROMPT_MARK ?? "E2E-SUBMIT-42";
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const FRAMES_DIR = process.env.FRAMES_DIR ?? join("test-results", "e2e-submission-frames");
const REPORT_JSON = process.env.REPORT_JSON ?? join("test-results", "e2e-submission-report.json");

const PROMPT = `Alpha line ${PROMPT_MARK}
Bravo second line
Charlie third line with a longer body so the composer expands
Delta fourth line
Echo fifth line`;

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        object: "list",
        data: [{ id: "gpt-4o-mini", object: "model", owned_by: "e2e" }],
      }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      const prompt = (() => { try { return JSON.parse(body).messages.at(-1).content; } catch { return "echo"; } })();
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const send = (d) => res.write(`data: ${JSON.stringify(d)}\n\n`);
      send({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" } }] });
      const pad = MODEL_REPLY_WORDS > 0 ? ` ${Array(MODEL_REPLY_WORDS).fill("streaming words").join(" ")}` : "";
      const words = `model reply for ${String(prompt).slice(0, 40)}${pad}`.split(" ");
      const finish = () => {
        send({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        res.end();
      };
      if (MODEL_STREAM_MS > 0) {
        const tickMs = Math.max(16, Math.round(MODEL_STREAM_MS / 80));
        const chunk = Math.max(1, Math.ceil(words.length / 80));
        let wi = 0;
        setTimeout(() => {
          const timer = setInterval(() => {
            for (let k = 0; k < chunk && wi < words.length; k += 1, wi += 1) {
              send({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: `${wi ? " " : ""}${words[wi]}` } }] });
            }
            if (wi >= words.length) {
              clearInterval(timer);
              finish();
            }
          }, tickMs);
        }, MODEL_THINK_MS);
        return;
      }
      setTimeout(() => {
        words.forEach((word, i) => send({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: `${i ? " " : ""}${word}` } }] }));
        finish();
      }, MODEL_THINK_MS);
      return;
    }
    res.writeHead(404);
    res.end();
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const mockPort = server.address().port;

// Register the mock as a provider in the isolated agent dir's models.json, so the composer's
// model picker offers E2E/gpt-4o-mini and the runtime answers from the local echo server.
if (AGENT_DIR) {
  mkdirSync(AGENT_DIR, { recursive: true });
  writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify({
    providers: {
      E2E: {
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        apiKey: "{env:E2E_OPENAI_KEY}",
        models: [{ id: "gpt-4o-mini", name: "E2E Echo", contextWindow: 4096, maxTokens: 512 }],
      },
    },
  }));
  writeFileSync(join(AGENT_DIR, "settings.json"), JSON.stringify({
    defaultProvider: "E2E",
    defaultModel: "gpt-4o-mini",
  }));
}

// A small, quiet existing session so SCENARIO=existing opens instantly.
const FIXTURE_ID = "e2e-composer-submission-session";
const FIXTURE_CWD = join(AGENT_DIR ?? tmpdir(), "submission-project");
if (AGENT_DIR) {
  const encoded = FIXTURE_CWD.replace(/[^A-Za-z0-9]/g, "-");
  const dir = join(AGENT_DIR, "sessions", encoded);
  mkdirSync(dir, { recursive: true });
  mkdirSync(FIXTURE_CWD, { recursive: true });
  // The project bar's /api/worktrees and /api/cwd/status reads answer 403 for a folder
  // that is not a repository root: the fixture is a project, so it is a repository.
  try { execSync("git init -q", { cwd: FIXTURE_CWD, stdio: "ignore" }); } catch { /* not fatal: the bar just reports the folder plainly */ }
  const at = (offset) => new Date(Date.now() - offset).toISOString();
  writeFileSync(join(dir, `${at(60000).replace(/[:.]/g, "-")}_${FIXTURE_ID}.jsonl`), [
    { type: "session", version: 3, id: FIXTURE_ID, timestamp: at(60000), cwd: FIXTURE_CWD },
    { type: "model_change", id: "m1", parentId: null, provider: "openai", modelId: "gpt-4o-mini", timestamp: at(59000) },
    { type: "message", id: "u1", parentId: "m1", message: { role: "user", content: "E2E quiet fixture prompt", timestamp: at(58000) } },
    { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "E2E quiet fixture reply" }], timestamp: at(57000), usage: { prompt: 1, completion: 1 } } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
}

// The fixture folder is a project the page opens by URL: the file-access allow-list is the
// server's gate for /api/worktrees, /api/models and /api/cwd/status, and a fresh isolated
// agent dir knows the folder only through the seeded session. Grant it (the same record a
// user's "Allow browsing" writes), so the composer's project bar reads 200s, not 403s.
if (AGENT_DIR) {
  mkdirSync(join(AGENT_DIR, "pi-web"), { recursive: true });
  const granted = realpathSync(FIXTURE_CWD);
  writeFileSync(join(AGENT_DIR, "pi-web", "allowed-roots.json"), JSON.stringify({ version: 1, roots: [granted] }, null, 2));
}

rmSync(FRAMES_DIR, { recursive: true, force: true });
mkdirSync(FRAMES_DIR, { recursive: true });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

// Simulate a slow runtime session creation (the real birth takes seconds on a local-model
// machine: extensions binding + MCP warm-up) by delaying the reserve POST.
const netEvents = [];
let clickAt = 0;
if (NEW_SESSION_DELAY_MS > 0) {
  await context.route("**/api/agent/new", async (route) => {
    const req = route.request();
    if (req.method() !== "POST") { await route.continue(); return; }
    netEvents.push({ t: Date.now() - clickAt, ev: "new:intercepted" });
    await new Promise((r) => setTimeout(r, NEW_SESSION_DELAY_MS));
    netEvents.push({ t: Date.now() - clickAt, ev: "new:continued" });
    await route.continue();
  });
}

const page = await context.newPage();
const consoleLines = [];
page.on("console", (msg) => { if (["error", "warning"].includes(msg.type())) consoleLines.push(`${msg.type()}: ${msg.text().slice(0, 300)}`); });
page.on("pageerror", (err) => consoleLines.push(`pageerror: ${String(err).slice(0, 300)}`));
page.on("request", (req) => {
  const url = req.url();
  if (!url.includes("/api/")) return;
  const path = url.replace(BASE_URL, "").split("?")[0];
  if (/(agent\/new|agent\/[^/]+$|events|api\/sessions$|scheduled-tasks)/.test(path) && ["POST", "GET"].includes(req.method())) {
    netEvents.push({ t: clickAt ? Date.now() - clickAt : -1, ev: `${req.method()} ${path}` });
  }
});
page.on("response", (res) => {
  if (res.status() >= 400 && res.url().includes("/api/")) {
    netEvents.push({ t: clickAt ? Date.now() - clickAt : -1, ev: `HTTP ${res.status()} ${res.url().replace(BASE_URL, "").split("?")[0]}` });
  }
});

await page.goto(`${BASE_URL}${SCENARIO === "existing" ? `/?session=${FIXTURE_ID}` : ""}`, { waitUntil: "domcontentloaded" });
// The update reminder is unrelated to the measured transition and overlays the dock.
await page.addStyleTag({ content: ".native-update-reminder{display:none !important}" });

async function selectMockModel() {
  const modelButton = page.locator("button").filter({ has: page.locator('span[aria-hidden="true"]') }).and(page.locator("text", "Model")).first();
  await modelButton.waitFor({ state: "visible", timeout: 20_000 });
  await modelButton.click();
  const row = page.locator("div,button").filter({ has: page.locator('span[title="E2E/gpt-4o-mini"]') }).filter({ hasNot: page.locator("div,button") }).last();
  await row.waitFor({ state: "visible", timeout: 15_000 });
  await row.click();
}

async function composerOpen() {
  await page.locator(".chat-composer").waitFor({ state: "visible", timeout: 15_000 });
  await page.locator(".chat-input-textarea").waitFor({ state: "visible", timeout: 15_000 });
}

// The isolated settings.json names the echo provider as the default, so the composer
// starts ready; no picker interaction is part of the measured transition.
await composerOpen();
await page.fill(".chat-input-textarea", PROMPT);
if (SCENARIO === "attach") {
  // A 1x1 PNG the reader attaches, then sends: the pictures travel as the prompt's
  // row. The strip above the composer must be gone by the time the row lands and
  // must never come back from the draft stores (the promotion used to repaint it).
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const { tmpdir } = await import("node:os");
  const attachPath = join(tmpdir(), `e2e-attach-${Date.now()}.png`);
  writeFileSync(attachPath, png);
  await page.setInputFiles(".composer-attachment-input", attachPath);
  await page.locator(".composer-attachment-thumb").first().waitFor({ state: "visible", timeout: 5_000 });
}
await page.locator(".chat-composer-expand").click();
await page.waitForTimeout(350);

const cdp = await context.newCDPSession(page);
const frames = [];
let frameSeq = 0;
cdp.on("Page.screencastframe", (frame) => {
  const t = Date.now() - clickAt;
  frames.push({ seq: frameSeq, t });
  const file = join(FRAMES_DIR, `frame-${String(frameSeq).padStart(4, "0")}-t${String(t).padStart(6, "0")}.jpg`);
  writeFileSync(file, Buffer.from(frame.data, "base64"));
  frameSeq += 1;
});

await cdp.send("Page.startScreencast", { format: "jpeg", quality: 55, maxWidth: 1100, everyNthFrame: 1 }).catch(() => {});

await page.evaluate(({ mark }) => {
  window.__samples = [];
  window.__click = 0;
  const origAnimate = Element.prototype.animate;
  window.__animLog = [];
  Element.prototype.animate = function (keyframes, options) {
    const cls = typeof this.className === "string" ? this.className : String(this.className ?? "");
    window.__animLog.push({
      t: Math.round(performance.now() - (window.__click || 0)),
      cls: cls.slice(0, 44),
      kf: JSON.stringify(keyframes).slice(0, 220),
      opts: JSON.stringify(options ?? null).slice(0, 120),
    });
    return origAnimate.call(this, keyframes, options);
  };
  const sample = () => {
    const now = performance.now();
    const card = document.querySelector(".chat-composer");
    const ta = document.querySelector(".chat-input-textarea");
    const welcome = document.querySelector(".new-session-welcome");
    const scroll = document.querySelector(".chat-scroll-container");
    const rows = [...document.querySelectorAll(".message-user")].filter((el) => el.textContent.includes(mark));
    const row = rows[0] ?? null;
    const rec = {
      t: Math.round(now - (window.__click || now)),
      cardH: card ? Math.round(card.getBoundingClientRect().height) : null,
      fold: card?.dataset.folding ?? "0",
      taLen: ta ? ta.value.length : null,
      taOp: ta ? Number(getComputedStyle(ta).opacity).toFixed(2) : null,
      taTr: ta ? (getComputedStyle(ta).transform ?? "none") : null,
      wel: welcome ? 1 : 0,
      imgs: document.querySelectorAll(".composer-attachment-thumb").length,
      slc: document.querySelectorAll(".send-later-pending-creating").length,
      dockOpt: document.querySelectorAll("[data-send-later-optimistic]").length,
      ds: document.querySelector(".chat-composer")?.getAttribute("data-send-later") ?? null,
      mu: [...document.querySelectorAll(".message-user")].some((el) => (el.innerText || "").includes("Alpha line")) ? 1 : 0,
      sbx: [...document.querySelectorAll(".session-item-title")].some((el) => (el.textContent || "").includes("E2E-SUBMIT-42")) ? 1 : 0,
      snT: window.__sn && window.__click ? Math.round(window.__sn - window.__click) : null,
      dk: document.querySelector(".chat-send-later-dock") ? 1 : 0,
      dkTr: (() => { const r = document.querySelector("[data-send-later-optimistic]"); return r ? (getComputedStyle(r).transform ?? "none") : null; })(),
      e2eOpt: document.querySelector(".chat-send-later-dock")?.getAttribute("data-e2e-opt") ?? "nodock",
      e2ePend: document.querySelector(".chat-send-later-dock")?.getAttribute("data-e2e-pend") ?? "nodock",
      dockCount: document.querySelectorAll(".chat-send-later-dock-row").length,
      slr: document.querySelectorAll(".chat-send-later-dock .send-later-pending:not(.send-later-pending-creating)").length,
      phS: (scroll?.innerText ?? "").includes("Sending prompt...") ? 1 : 0,
      phW: (scroll?.innerText ?? "").includes("Waiting for model...") ? 1 : 0,
      row: row ? 1 : 0,
      rowTr: row ? getComputedStyle(row).transform : null,
      rowOp: row ? Number(getComputedStyle(row).opacity).toFixed(2) : null,
      anims: document.getAnimations().map((a) => `${(a.animationName ?? a.constructor?.name ?? "?").slice(0, 18)}:${a.playState}`).slice(0, 6).join(","),
      scrollH: scroll ? Math.round(scroll.scrollHeight) : null,
      scrollTop: scroll ? Math.round(scroll.scrollTop) : null,
      dist: scroll ? Math.round(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight) : null,
    };
    window.__samples.push(rec);
    window.__raf = requestAnimationFrame(sample);
  };
  window.__raf = requestAnimationFrame(sample);
}, { mark: PROMPT_MARK });

// The composer's expanded card must be the visual origin; capture its box at click.
if (SCENARIO === "send-later") {
  // Arm a real moment through the composer's `+` (the 15-minutes preset) so the press
  // schedules instead of sending. The task fires long after the driver tears down.
  await page.locator(".composer-plus-button").click();
  await page.locator('.composer-plus-pages[data-page="root"] .composer-plus-row').filter({ hasText: "Send Later" }).first().focus();
  await page.keyboard.press("Enter");
  await page.locator('.composer-plus-page.is-sub .composer-plus-row').first().waitFor({ state: "attached", timeout: 5_000 });
  await page.locator('.composer-plus-page.is-sub .composer-plus-row').first().focus();
  await page.keyboard.press("Enter");
  // The armed state is the composer card's own data attribute: the tray's pill sits in a
  // zero-height row while folded, so `visible` here would be a clipped box's rumor.
  await page.locator(".chat-composer[data-send-later=\"true\"]").waitFor({ state: "attached", timeout: 5_000 }).catch(async () => {
    console.log(JSON.stringify(await page.evaluate(() => ({
      page: document.querySelector(".composer-plus-pages")?.dataset?.page ?? null,
      active: document.activeElement?.className ?? String(document.activeElement?.tagName),
      activeText: document.activeElement?.textContent?.slice(0, 40) ?? "",
      pill: Boolean(document.querySelector(".composer-send-later-pill")),
      menuOpen: Boolean(document.querySelector(".composer-plus-menu")),
      presets: [...document.querySelectorAll('.composer-plus-pages[data-page="send-later"] .composer-plus-row')].map((b) => b.textContent?.slice(0, 30)),
    }))));
    throw new Error("send-later: the moment did not arm");
  });
}

const originBox = await page.locator(".chat-composer").boundingBox();

if (SCENARIO === "send-later") {
  console.log("PRE-CLICK", JSON.stringify(await page.evaluate(() => ({
    ds: document.querySelector(".chat-composer")?.dataset?.sendLater ?? null,
    pill: document.querySelector(".composer-send-later-pill-time")?.textContent ?? null,
    ta: document.querySelector(".chat-input-textarea")?.value.slice(0, 20) ?? null,
    btnAction: document.querySelector(".composer-send-button")?.dataset?.action ?? null,
    btnTitle: document.querySelector(".composer-send-button")?.title ?? null,
    expanded: document.querySelector(".chat-composer")?.dataset?.expanded ?? null,
  }))));
}
clickAt = Date.now();
await page.evaluate(() => { window.__click = performance.now(); });
await page.locator(".composer-send-button").click();

// Paint-truth burst: the CDP screencast emits nothing in headless, so capture real
// composited frames right after the click. This is what distinguishes a true flash
// (a tall intermediate card PAINTED) from mid-microtask rect reads in the sampler.
for (let shot = 0; shot < 24; shot += 1) {
  const t = Math.round(Date.now() - clickAt);
  await page.screenshot({ path: join(FRAMES_DIR, `shot-${String(shot).padStart(2, "0")}-t${String(t).padStart(5, "0")}.png`), type: "png", fullPage: false }).catch(() => {});
}

if (SCENARIO === "follow") {
  // Mid-run bottom-follow: the reader scrolls up, then wheels down and stops a little
  // short of the bottom. Crossing the reattach line must GLIDE the last stretch -
  // the old one-frame snap to the exact bottom read as a jump.
  // Let the stream build a tall transcript first, then scroll up mid-run.
  await page.waitForTimeout(2600);
  await page.mouse.move(600, 420);
  await page.evaluate(() => {
    const c = document.querySelector(".chat-scroll-container");
    c.scrollTop = Math.max(0, c.scrollHeight - c.clientHeight - 420);
  });
  await page.waitForTimeout(900);
  for (let i = 0; i < 120; i += 1) {
    const d = await page.evaluate(() => {
      const c = document.querySelector(".chat-scroll-container");
      return c.scrollHeight - c.scrollTop - c.clientHeight;
    });
    if (d < 120) break;
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(1200);
}

// Watch for the model echo (the run completed) — then let the sampler run 1.2s more.
const deadline = Date.now() + 45_000;
let assistantDone = false;
while (Date.now() < deadline) {
  if (SCENARIO === "send-later") {
    // The "run" for a Send Later press is the real waiting card taking the optimistic
    // row's slot - that is the delivery to confirm.
    assistantDone = await page.locator(".chat-send-later-dock .send-later-pending:not(.send-later-pending-creating)").first().isVisible().catch(() => false);
  } else {
    assistantDone = await page.locator("text=model reply for").first().isVisible().catch(() => false);
  }
  if (assistantDone) break;
  await page.waitForTimeout(200);
}

// B1/B2 on the send-later page: "New session" of the folder is a clean page (the card
// belongs to the page that scheduled it - "it would incorrectly open the previous new
// session"), and the sidebar's synthetic row opens THE CARD'S PAGE - not the Scheduled
// task detail, not a promoted `?session=` conversation. Then the Send-now step below runs
// on that opened page.
let slClean = null;
let slRow = null;
if (SCENARIO === "send-later" && assistantDone) {
  await page.locator("text=submission-project").first().click({ timeout: 3_000 }).catch(() => {});
  await page.waitForTimeout(600);
  await page.locator('button[aria-label^="New session in"]').first().click({ timeout: 3_000 }).catch(() => {});
  await page.waitForTimeout(900);
  slClean = await page.evaluate(() => ({
    dock: document.querySelectorAll(".chat-send-later-dock").length,
    welcome: !!document.querySelector(".new-session-welcome-title"),
  }));
  const slRowTitle = page.locator('.session-item-title:has-text("Alpha line")');
  try {
    await slRowTitle.first().waitFor({ state: "visible", timeout: 2500 });
  } catch {
    // The project group is collapsed - open it, then find the row.
    await page.locator("text=submission-project").first().click({ timeout: 3_000 }).catch(() => {});
    await page.waitForTimeout(700);
  }
  await slRowTitle.first().click({ timeout: 3_000 }).catch(() => {});
  await page.waitForTimeout(1000);
  slRow = await page.evaluate(() => ({
    dock: document.querySelectorAll(".chat-send-later-dock").length,
    card: document.querySelectorAll(".chat-send-later-dock .send-later-pending:not(.send-later-pending-creating)").length,
    url: location.search.slice(0, 60),
    welcome: !!document.querySelector(".new-session-welcome-title"),
    ls: Object.keys(localStorage).filter((k) => k.includes("send-later-dock")).length,
  }));
  console.log("SLB1B2", JSON.stringify({ slClean, slRow }));
}

// The ↑ on the real waiting card, pressed from the New Session page that scheduled it: the
// page must take the ordinary send's road (open the conversation, retarget the task, run) and
// the prompt must arrive as an ordinary message, with a normal sidebar row that stays.
let sn = { user: false, reply: false };
if (SCENARIO === "send-later" && assistantDone) {
  await page.evaluate(() => { window.__sn = performance.now(); });
  await page.locator('.chat-send-later-dock button[aria-label="Send it now"]').first().click({ timeout: 5_000 });
  const dl2 = Date.now() + 30_000;
  while (Date.now() < dl2) {
    sn.user = await page.locator(".message-user", { hasText: "Alpha line" }).first().isVisible().catch(() => false);
    if (sn.user) break;
    await page.waitForTimeout(200);
  }
  console.log("SBX", JSON.stringify(await page.evaluate(() => [...document.querySelectorAll(".session-item-title")].map((el) => (el.textContent || "").slice(0, 40)).slice(0, 8))));
  if (sn.user) {
    const dl3 = Date.now() + 20_000;
    while (Date.now() < dl3) {
      sn.reply = await page.locator("text=model reply for").first().isVisible().catch(() => false);
      if (sn.reply) break;
      await page.waitForTimeout(200);
    }
  }
  await page.waitForTimeout(1500);
  // The driver's sidebar keeps the project tree collapsed; the conversation row is
  // under the project header. Open it, then read the row titles.
  await page.locator("text=submission-project").first().click().catch(() => {});
  await page.waitForTimeout(700);
  console.log("SBX3", JSON.stringify(await page.evaluate(() => ({
    titles: [...document.querySelectorAll(".session-item-title")].map((el) => (el.textContent || "").slice(0, 30)).slice(0, 6),
  }))));
  console.log("SBX2", JSON.stringify(await page.evaluate(async () => ({
    items: document.querySelectorAll(".session-item").length,
    titles: [...document.querySelectorAll(".session-item-title")].map((el) => (el.textContent || "").slice(0, 30)).slice(0, 6),
    side: Boolean(document.querySelector(".app-sidebar, .session-sidebar, aside")),
    text: (document.querySelector(".app-sidebar")?.innerText ?? "NONE").replace(/\n/g, "|").slice(0, 160),
    api: await fetch("/api/sessions").then((r) => r.json()).then((j) => (j.sessions ?? []).map((s) => ({ id: String(s.id).slice(0, 8), name: s.name, mc: s.messageCount, rel: s.relation && s.relation.kind }))).catch(() => "ERR"),
  }))));
}

await page.waitForTimeout(1200);

const samples = await page.evaluate(() => {
  cancelAnimationFrame(window.__raf);
  const out = window.__samples;
  window.__samples = [];
  return out;
});
await cdp.send("Page.stopScreencast").catch(() => {});

// ---- milestone summary ----
const milestone = (pred) => {
  const s = samples.find(pred);
  return s ? s.t : null;
};
const first = (key, value) => milestone((s) => s[key] === value);
const lastOf = (key, value) => {
  const idx = samples.map((s, i) => (s[key] === value ? i : -1)).filter((i) => i >= 0).pop();
  return idx === undefined ? null : samples[idx].t;
};
const jumps = [];
for (let i = 1; i < samples.length; i += 1) {
  const prev = samples[i - 1];
  const cur = samples[i];
  const dCard = (cur.cardH ?? 0) - (prev.cardH ?? 0);
  const dScrollTop = (cur.scrollTop ?? 0) - (prev.scrollTop ?? 0);
  const dScrollH = (cur.scrollH ?? 0) - (prev.scrollH ?? 0);
  if (Math.abs(dCard) > 30) jumps.push({ t: cur.t, what: `cardH ${prev.cardH}->${cur.cardH}`, wel: cur.wel, row: cur.row });
  if (cur.wel !== prev.wel) jumps.push({ t: cur.t, what: `welcome ${prev.wel}->${cur.wel}`, card: cur.cardH, row: cur.row });
  if (cur.row !== prev.row) jumps.push({ t: cur.t, what: `row ${prev.row}->${cur.row}`, card: cur.cardH, wel: cur.wel });
  if (Math.abs(dScrollTop) > 40) jumps.push({ t: cur.t, what: `scrollTop ${prev.scrollTop}->${cur.scrollTop}`, wel: cur.wel, row: cur.row, dH: dScrollH });
}
const doublePrompt = samples.filter((s) => (s.taLen ?? 0) > 0 && s.row === 1).map((s) => s.t);
const rowAnimFrames = samples.filter((s) => s.row === 1 && s.rowTr && s.rowTr !== "none");
const dkAnimFrames = samples.filter((s) => s.dk === 1 && s.dkTr && s.dkTr !== "none");

const finalAnimLog = await page.evaluate(() => window.__animLog ?? []);

// The New Session page opened after the run must be empty: the sent prompt and its
// pictures live in the conversation now, not in the parked new-session draft.
let newPageCheck = null;
if ((SCENARIO === "attach" || SCENARIO === "send-later") && assistantDone) {
  await page.goto(`${BASE_URL}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  newPageCheck = await page.evaluate(() => ({
    textLen: (document.querySelector(".chat-input-textarea")?.value ?? "MISSING").length,
    thumbs: document.querySelectorAll(".composer-attachment-thumb").length,
    dock: document.querySelectorAll(".chat-send-later-dock .send-later-pending:not(.send-later-pending-creating)").length,
  }));
}

const summary = {
  scenario: SCENARIO,
  newSessionDelayMs: NEW_SESSION_DELAY_MS,
  originBox,
  milestones: {
    t_fold_start: first("fold", "true"),
    t_fold_end: lastOf("fold", "true"),
    t_text_cleared: first("taLen", 0),
    t_welcome_gone: first("wel", 0),
    t_row_present: first("row", 1),
    t_imgs_gone: first("imgs", 0),
    imgs_final: samples.length ? samples[samples.length - 1].imgs : null,
    t_phase_sending: first("phS", 1),
    t_phase_waiting: first("phW", 1),
    t_dock_open: first("dk", 1),
    t_dock_anim_start: dkAnimFrames.length ? dkAnimFrames[0].t : null,
    t_dock_anim_end: dkAnimFrames.length ? dkAnimFrames[dkAnimFrames.length - 1].t : null,
    t_slc_present: first("slc", 1),
    slc_phases_seen: samples.some((s) => s.phS === 1) ? 1 : 0,
    t_slr_present: first("slr", 1),
    slc_final: samples.length ? samples[samples.length - 1].slc : null,
    t_row_anim_start: rowAnimFrames.length ? rowAnimFrames[0].t : null,
    t_row_anim_end: rowAnimFrames.length ? rowAnimFrames[rowAnimFrames.length - 1].t : null,
    t_assistant: assistantDone ? Date.now() - clickAt : null,
    sn,
    t_sn_click: (() => { const f = samples.find((s) => s.snT != null); return f ? f.snT : null; })(),
    t_sn_user: first("mu", 1),
    t_sn_sidebar: first("sbx", 1),
    t_sn_card_gone: (() => { const f = samples.find((s) => s.mu === 1 && s.slr === 0); return f ? f.t : null; })(),
    // The expected beats after the press: the card never returns, the prompt row is the
    // click's answer, and the two running phases show in order.
    // True reappearance: the card is gone (the click's fold retired it) and a LATER frame shows
    // it again - the report "the card disappears, comes back for three seconds, disappears".
    // Frames of the opening fold are not a reappearance.
    sn_card_reappear: (() => {
      const c = samples.find((s) => s.snT != null);
      if (!c) return null;
      let gone = false;
      let frames = 0;
      for (const s of samples) {
        if (s.t < c.t) continue;
        if (s.slr > 0 && gone) frames += 1;
        if (s.slr === 0) gone = true;
      }
      return frames;
    })(),
    t_sn_phase_sending: (() => { const c = samples.find((s) => s.snT != null); if (!c) return null; const f = samples.find((s) => s.t >= c.t && s.phS === 1); return f ? f.t - c.t : null; })(),
    t_sn_phase_waiting: (() => { const c = samples.find((s) => s.snT != null); if (!c) return null; const f = samples.find((s) => s.t >= c.t && s.phW === 1); return f ? f.t - c.t : null; })(),
    sn_row_gap: (() => { const c = samples.find((s) => s.snT != null); return c && first("mu", 1) != null ? first("mu", 1) - c.t : null; })(),
    sn_final: (() => { const l = samples[samples.length - 1]; return l ? { mu: l.mu, sbx: l.sbx, slr: l.slr } : null; })(),
  },
  network: netEvents,
  animLog: (finalAnimLog ?? []).slice(0, 40),
  doublePromptFrames: doublePrompt,
  followGlide: (() => {
    // The crossing that matters: the reader's wheel-down reattach after they scrolled
    // up mid-run (the send-time tail state is not a reattach).
    const up = samples.findIndex((s) => (s.dist ?? 0) > 350);
    const re = up >= 0
      ? samples.findIndex((s, i) => i > up && (s.dist ?? 1e9) < 96 && (samples[i - 1].dist ?? 1e9) >= 96)
      : -1;
    if (re < 0) return null;
    let maxJump = 0;
    for (let i = Math.max(1, re - 2); i < Math.min(samples.length, re + 50); i += 1) {
      const d = (samples[i].scrollTop ?? 0) - (samples[i - 1].scrollTop ?? 0);
      if (d > maxJump) maxJump = d;
    }
    let frames = 0;
    for (let i = re; i < samples.length && (samples[i].dist ?? 0) > 12; i += 1) frames += 1;
    return { t: samples[re].t, dist: samples[re].dist, maxJumpPx: maxJump, glideFrames: frames };
  })(),
  newPageCheck,
  slClean,
  slRow,
  jumps,
  samplesCount: samples.length,
  samples,
  consoleLines: consoleLines.slice(-40),
  frames: frames.length,
};
mkdirSync("test-results", { recursive: true });
writeFileSync(REPORT_JSON, JSON.stringify(summary, null, 2));

const brief = { ...summary, samples: undefined };
console.log(JSON.stringify(brief, null, 2));

await browser.close();
server.close();
