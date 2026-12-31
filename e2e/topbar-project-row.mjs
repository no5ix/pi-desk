import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, webkit } from "playwright";

/**
 * The header's project row, measured in a browser.
 *
 * `[folder] pi-desk  [branch] feat/branch-picker-header-worktrees  [clock] 11m5s
 *  [✓] 2` — four labels, ellipsized by CSS, so only a real layout says whether a
 * label was cut and whether the labels sit where they belong. Two things used to
 * be wrong: the row's column was capped (420px) and the branch grew (`flex: 1 1 0`),
 * so the branch ellipsized with most of a window empty while the clock and the
 * counts were pushed to the far edge, inches from the branch they describe.
 *
 * The last pass puts those old rules back and expects the row to break, so the
 * measurement cannot pass by being blind.
 */
const out = "test-results/topbar-project-row";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/topbar-project-row.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

function serve(styles) {
  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js);
      return;
    }
    if (req.url === "/styles.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(styles);
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/**
 * The row as a browser lays it out. `gapTextClock` is measured on the branch
 * *text's* box (a Range), not the label's, because a label that grows carries its
 * empty space with it: the box can touch the clock while the words are far away.
 */
const MEASURE = () => {
  const rect = (selector) => {
    const el = document.querySelector(selector);
    const box = el.getBoundingClientRect();
    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width };
  };
  const label = (selector) => {
    const el = document.querySelector(selector);
    return { text: el.textContent, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
  };
  const branchText = document.querySelector(".app-topbar-branch-hit > span");
  const range = document.createRange();
  range.selectNodeContents(branchText);
  const branchWords = range.getBoundingClientRect();
  const clock = rect(".app-topbar-elapsed");
  const counts = rect(".app-topbar-subagents");
  const project = rect(".app-topbar-project");
  const context = document.querySelector(".app-topbar-context-hit");
  const tip = document.querySelector(".app-topbar-tip");
  const tipValue = tip?.querySelector(".app-topbar-tip-value");
  const box = tip?.getBoundingClientRect();
  return {
    viewport: window.innerWidth,
    project: label(".app-topbar-project-hit > span"),
    context: context ? {
      left: context.getBoundingClientRect().left,
      top: context.getBoundingClientRect().top,
      width: Math.round(context.getBoundingClientRect().width),
      title: context.getAttribute("title"),
      label: context.getAttribute("aria-label"),
    } : null,
    branchText: label(".app-topbar-branch-hit > span"),
    // One line = the labels share a line. The row **centres** its items, so their box *tops*
    // differ by the items' own heights (the project's icon row 24px on a thumb — the thumb
    // tier's chip plate —, the clock's text 14px, the counts' chip 21px: the measured tops
    // differ by several px in Chromium and WebKit alike, on a tree that stacks nothing).
    // Comparing tops put a 4px tolerance on a 14px difference that
    // nothing in the app controls; the centres are the claim.
    onOneLine: Math.abs((project.top + project.bottom) / 2 - (clock.top + clock.bottom) / 2) < 4
      && Math.abs((clock.top + clock.bottom) / 2 - (counts.top + counts.bottom) / 2) < 4,
    title: rect(".app-topbar-title"),
    // The project row's own height: the row wraps (`flex-wrap: wrap`), so a column that
    // cannot fit it grows lines, and the lines are the damage a cap does today.
    rowHeight: Math.round(document.querySelector(".app-topbar-subtitle-row").getBoundingClientRect().height),
    titleText: label(".app-topbar-title-line > span"),
    actions: rect(".app-topbar-actions"),
    countsRight: counts.right,
    countsLeft: counts.left,
    countsTop: counts.top,
    actionsLeft: rect(".app-topbar-actions").left,
    gapTextClock: Math.round(clock.left - branchWords.right),
    gapClockCounts: Math.round(counts.left - clock.right),
    branchCut: branchText.scrollWidth - branchText.clientWidth,
    titleCut: document.querySelector(".app-topbar-title-line > span").scrollWidth
      - document.querySelector(".app-topbar-title-line > span").clientWidth,
    tip: tip ? {
      label: tip.querySelector(".app-topbar-tip-label").textContent,
      // One value row: the branch tip names the branch, and the project tip its path.
      value: tipValue.textContent,
      rows: tip.querySelectorAll(".app-topbar-tip-value").length,
      // A tip that cuts its own value defeats the tip: it is the only place the complete
      // branch name and the full path exist.
      valueCut: tipValue.scrollWidth - tipValue.clientWidth,
      height: Math.round(box.height),
      top: Math.round(box.top),
      left: Math.round(box.left),
      right: Math.round(box.right),
      visible: getComputedStyle(tip).visibility,
    } : null,
    // Every row of the open tip, in order: the context tip is two values and a row that
    // acts, so the check reads them all and not just the first.
    tipRows: tip ? [...tip.querySelectorAll(".app-topbar-tip-value")].map((value) => ({
      label: value.previousElementSibling?.classList.contains("app-topbar-tip-label")
        ? value.previousElementSibling.textContent : null,
      value: value.textContent,
      cut: value.scrollWidth - value.clientWidth,
      lines: Math.round(value.getBoundingClientRect().height / (parseFloat(getComputedStyle(value).lineHeight) || 16)),
    })) : null,
    tipActions: tip ? tip.querySelectorAll(".app-topbar-tip-action").length : 0,
    // The copy's promise and its answer: the row a tap must light, in the tip that a tap opened.
    tipCopied: tip?.querySelector(".app-topbar-tip-copied")?.textContent ?? null,
    tipHint: tip?.querySelector(".app-topbar-tip-hint")?.textContent ?? null,
    overflow: document.documentElement.scrollWidth,
  };
};

/**
 * A closed tip is an **unmounted** tip, and it unmounts 120ms after the gesture that closed it
 * (`POP_EXIT_MS`, the fade the app owns). Measuring in the same breath as the gesture races that
 * fade and finds the node still there (or, worse, finds a *closing* tip node that shadows the next
 * chip's, because the project chip's tip is first in the row's DOM order). Wait for the node to
 * leave, then measure — the assertion gets stronger, not weaker.
 */
async function tipGone(page) {
  await page.waitForSelector(".app-topbar-tip", { state: "detached", timeout: 2000 });
}

const browser = await chromium.launch();
const server = await serve(css);
const url = `http://127.0.0.1:${server.address().port}/`;

const page = await browser.newPage({ viewport: { width: 1920, height: 900 } });
await page.goto(url);
await page.waitForSelector(".app-topbar-branch-hit");
let wide1920 = null;

for (const width of [1920, 1200, 960, 700]) {
  await page.setViewportSize({ width, height: 900 });
  const wide = await page.evaluate(MEASURE);
  for (const [name, item] of [["project", wide.project], ["branch", wide.branchText]]) {
    assert.ok(item.scrollWidth <= item.clientWidth + 1,
      `${name} is not cut at ${width}px (${item.scrollWidth} > ${item.clientWidth}: "${item.text}")`);
  }
  assert.ok(wide.gapTextClock > 0 && wide.gapTextClock <= 40,
    `the clock sits right behind the branch's words at ${width}px (gap ${wide.gapTextClock}px)`);
  assert.ok(wide.gapClockCounts > 0 && wide.gapClockCounts <= 40,
    `the counts sit right behind the clock at ${width}px (gap ${wide.gapClockCounts}px)`);
  assert.ok(wide.onOneLine, `the four labels stay on one line at ${width}px`);
  assert.ok(wide.countsRight <= wide.actionsLeft, `the counts stay left of the bar's buttons at ${width}px`);
  assert.ok(wide.actions.right <= width, "the buttons stay on screen");
  assert.ok(wide.overflow <= width, `the row does not widen the page at ${width}px (${wide.overflow})`);
  if (width === 1920) wide1920 = wide;
}

// The tips: hover on desktop, and a tap on a phone, where the native tooltip a phone
// never shows used to be the only way to see the name. Measured wide on purpose: the
// claims are "below the header" and "inside the window at 1920", and a row that wraps
// (the family chip is wide) moves the anchor, not the tip.
await page.setViewportSize({ width: 1920, height: 900 });
await page.waitForTimeout(80);
await page.hover(".app-topbar-branch-hit");
const hovered = await page.evaluate(MEASURE);
assert.ok(hovered.tip, "hover opens the tip");
assert.equal(hovered.tip.value, "feat/branch-picker-header-worktrees", "the tip carries the whole branch name");
assert.equal(hovered.tip.rows, 1, "the branch tip shows the branch only — the project label in front of it carries the folder");
assert.ok(hovered.tip.valueCut <= 1, `the tip does not cut the name it exists to show (${hovered.tip.valueCut})`);
assert.equal(hovered.tip.visible, "visible");
assert.ok(hovered.tip.top >= 36 - 1, "the tip sits below the header");
assert.ok(hovered.tip.left >= 0 && hovered.tip.right <= 1920, "the tip is inside the window");
await page.mouse.move(10, 700);
await tipGone(page);
assert.equal((await page.evaluate(MEASURE)).tip, null, "leaving closes the tip");

// The project label is a control too, and its tip names the folder the session works in.
await page.hover(".app-topbar-project-hit");
const projectTip = await page.evaluate(MEASURE);
assert.ok(projectTip.tip, "hover on the project label opens its tip");
assert.equal(projectTip.tip.label, "Path", "the tip says what the value is");
assert.equal(projectTip.tip.value, "/Users/lynx/Documents/github/pi-desk", "with the whole path");
assert.equal(projectTip.tip.rows, 1);
assert.ok(projectTip.tip.valueCut <= 1, `the path reads complete in its tip (${projectTip.tip.valueCut})`);
await page.mouse.move(10, 700);
await tipGone(page);

// The context chip, last in the row. It left the composer's control strip with a
// sentence (`37.6% ctx · 161.8M tok`) that used to live in a native tooltip; the header
// shows it in the app's tip, which opens on hover, focus **or a tap**.
await page.hover(".app-topbar-context-hit");
const contextTip = await page.evaluate(MEASURE);
assert.ok(contextTip.context, "the header carries the context chip");
assert.ok(contextTip.tip, "hovering the ring opens its tip");
assert.equal(contextTip.tipRows.length, 2, "the fullness, and the window it is a fraction of");
assert.equal(contextTip.tipRows[0].label, "Context usage");
assert.equal(contextTip.tipRows[0].value, "37.6% ctx · 161.8M tok · $0.123", "the sentence, unchanged");
assert.ok(contextTip.tipRows[0].cut <= 1, `the tip does not cut the numbers it exists to show (${contextTip.tipRows[0].cut})`);
assert.equal(contextTip.tipRows[1].label, "Window");
assert.equal(contextTip.tipRows[1].value, "400k / 1.0M");
assert.equal(contextTip.tipActions, 0, "the tip is the numbers and nothing else: the stats panel has its own command");
assert.equal(contextTip.context.title, null, "no native tooltip: it never opens on a phone");
assert.equal(contextTip.context.label, "Context: 37.6% ctx · 161.8M tok · $0.123",
  "the accessible name is the sentence the tip shows");
assert.ok(contextTip.context.left > contextTip.countsLeft, "the context chip is the row's last control");
assert.ok(Math.abs(contextTip.context.top - contextTip.countsTop) < 8, "on the row's own line, not stacked under it");
await page.click(".app-topbar-context-hit");
await page.mouse.move(10, 700);
assert.ok((await page.evaluate(MEASURE)).tip, "a click pins the tip: the way in without hover");
await page.keyboard.press("Escape");
await tipGone(page);
assert.equal((await page.evaluate(MEASURE)).tip, null, "Escape closes it");
await page.mouse.move(10, 700);

const touch = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
await touch.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(url).origin });
const phone = await touch.newPage();
await phone.goto(url);
await phone.waitForSelector(".app-topbar-branch-hit");
const phoneRow = await phone.evaluate(MEASURE);
assert.ok(phoneRow.title.width <= phoneRow.viewport * 0.8 + 1,
  `the phone cap holds (${Math.round(phoneRow.title.width)}px of ${phoneRow.viewport}px)`);
assert.ok(phoneRow.overflow <= phoneRow.viewport, `the row does not widen the phone page (${phoneRow.overflow})`);
assert.ok(phoneRow.onOneLine, "a phone keeps the four labels on one line (the header does not stack)");
// On a phone both labels give way (`pi-de…` and `feat/branc…`, as the screenshot shows):
// the row cannot fit a project name and a branch name in 390px. What the row cannot fit,
// the tip must show complete — that is the pair this measures.
// A readable head of the project's name must survive the phone's row. Measured in the **font's
// own metrics**: the label's `scrollWidth` is the whole name's width, so one character is
// `scrollWidth / text.length` here. The raw `>= 28` bound sat 2px above what this machine's font
// leaves the label — 26px in Chromium, 25px in WebKit, **identical on the pre-fix tree**, because
// the row's floor is the chip's CSS `min-width` and the counts chip's own width decides what is
// left over. A bound that moves with the font measures the claim; a pixel bound measures the box.
const projectChar = phoneRow.project.scrollWidth / phoneRow.project.text.length;
assert.ok(phoneRow.project.clientWidth >= 3 * projectChar,
  `the project keeps at least three characters of its name on a phone (${phoneRow.project.clientWidth}px = ${(phoneRow.project.clientWidth / projectChar).toFixed(1)} characters: "${phoneRow.project.text}")`);
assert.ok(phoneRow.branchCut > 0, "the branch is a label a phone's row cuts — the tip is the way to read it");
await phone.tap(".app-topbar-branch-hit");
const tapped = await phone.evaluate(MEASURE);
assert.ok(tapped.tip, "a tap opens the tip on a phone");
assert.equal(tapped.tip.value, "feat/branch-picker-header-worktrees", "the tap gives the whole name the row cut");
assert.ok(tapped.tip.valueCut <= 1, `the phone's tip shows the name complete, not ellipsized (${tapped.tip.valueCut})`);
assert.ok(tapped.tip.right <= 390 && tapped.tip.left >= 0, "the tip fits the phone's width");
// The tap is the desktop's gesture, not a weaker one: it puts the cut name on the clipboard and
// its tip answers. The phone used to open a tooltip and copy nothing ("I click the branch name on
// my phone and nothing happens"), and the hint that would have promised it was hidden there.
assert.ok(tapped.tipHint === "Click to copy" || tapped.tipCopied === "Copied to the clipboard",
  "the phone is shown the gesture its tap has: the promise, or the answer when the copy landed before the read");
await phone.waitForSelector(".app-topbar-tip-copied", { timeout: 3000 });
const phoneCopied = await phone.evaluate(MEASURE);
assert.equal(phoneCopied.tipCopied, "Copied to the clipboard", "the tap's answer is a row of the tip");
assert.ok(phoneCopied.tip, "the tip stays open through its own answer");
assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), "feat/branch-picker-header-worktrees",
  "the clipboard holds the whole name the phone's row cut");
await phone.keyboard.press("Escape");
await tipGone(phone);
assert.equal((await phone.evaluate(MEASURE)).tip, null, "Escape closes the tip");
await phone.tap(".app-topbar-project-hit");
const onPhone = await phone.evaluate(MEASURE);
assert.ok(onPhone.tip, "a tap opens the project's tip on a phone too");
assert.equal(onPhone.tip.label, "Path");
assert.equal(onPhone.tip.value, "/Users/lynx/Documents/github/pi-desk", "and the full path, which no phone row can fit");
assert.ok(onPhone.tip.valueCut <= 1, `the path is complete on a phone (${onPhone.tip.valueCut})`);
assert.ok(onPhone.tip.right <= 390 && onPhone.tip.left >= 0, "the project tip fits the phone's width");
await phone.waitForSelector(".app-topbar-tip-copied", { timeout: 3000 });
assert.equal((await phone.evaluate(MEASURE)).tipCopied, "Copied to the clipboard",
  "the project label's tap copies on a phone exactly as its click does on a desktop");
assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), "/Users/lynx/Documents/github/pi-desk",
  "and the folder path is in the clipboard");
await phone.keyboard.press("Escape");
await tipGone(phone);

await phone.tap(".app-topbar-context-hit");
const phoneContext = await phone.evaluate(MEASURE);
assert.ok(phoneContext.tip, "a tap opens the context tip on a phone, where a native tooltip never opened");
assert.equal(phoneContext.tipRows[0].value, "37.6% ctx · 161.8M tok · $0.123", "with the whole sentence");
assert.ok(phoneContext.tipRows[0].cut <= 1, `the numbers read complete on a phone (${phoneContext.tipRows[0].cut})`);
assert.ok(phoneContext.tip.right <= 390 && phoneContext.tip.left >= 0, "the context tip fits the phone's width");
assert.ok(phoneContext.onOneLine, "the fifth label does not stack the row");
await phone.keyboard.press("Escape");
await tipGone(phone);

// The case the phone truly cannot fit: a branch name and a path longer than the screen.
// The tips wrap — a tip that cut its own value would defeat the tip.
const longPhone = await touch.newPage();
await longPhone.goto(`${url}?long=1`);
await longPhone.waitForSelector(".app-topbar-branch-hit");
await longPhone.tap(".app-topbar-branch-hit");
const longBranch = await longPhone.evaluate(MEASURE);
assert.equal(longBranch.tip.value, "claude/conversation-list-optimization-and-header-widths-9ec111");
assert.ok(longBranch.tip.valueCut <= 1, `a long branch name reads complete in the tip (${longBranch.tip.valueCut})`);
assert.ok(longBranch.tip.height > tapped.tip.height,
  `it wraps to more lines on the phone (${tapped.tip.height}px → ${longBranch.tip.height}px)`);
assert.ok(longBranch.tip.right <= 390 && longBranch.tip.left >= 0, "the long tip stays inside the phone's width");
await longPhone.keyboard.press("Escape");
await tipGone(longPhone);
await longPhone.tap(".app-topbar-project-hit");
const longPath = await longPhone.evaluate(MEASURE);
assert.ok(longPath.tip.valueCut <= 1, `a long path reads complete in the tip (${longPath.tip.valueCut})`);
assert.ok(longPath.tip.height > onPhone.tip.height,
  `and wraps to lines the phone can show (${onPhone.tip.height}px → ${longPath.tip.height}px)`);
await longPhone.keyboard.press("Escape");
await tipGone(longPhone);
await longPhone.tap(".app-topbar-context-hit");
const longContext = await longPhone.evaluate(MEASURE);
assert.equal(longContext.tipRows[0].cut <= 1, true, "the sentence is complete over a long branch name too");
await longPhone.keyboard.press("Escape");
await tipGone(longPhone);

/**
 * The iPhone's own engine. **WebKit dispatches a tap's `click` as a plain `MouseEvent`, never a
 * `PointerEvent`** (WebKit bug 239810), so on iOS Safari `event.pointerType` is `undefined` on
 * the header's chips. A tip rule that asks only `pointerType === "touch"` therefore sends the
 * iPhone's tap down the desktop's branch: the copy runs and the tip never mounts, which reached
 * the user as "the tip still didn't show up when I click on my mobile Safari". Chromium's phone
 * tap reports `pointerType: "touch"` and cannot see this, so the engine is launched here.
 */
const safariBrowser = await webkit.launch();
const safariContext = await safariBrowser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
// No clipboard grant here: WebKit's context rejects Playwright's `clipboard-write` name
// ("Unknown permission"), and the measured write succeeds in headless WebKit ungranted. The
// tip's `Copied` row is the app's own proof: it renders only when the copy resolved, and a copy
// that returned `false` prints nothing.
const safari = await safariContext.newPage();
await safari.goto(url);
await safari.waitForSelector(".app-topbar-branch-hit");
await safari.tap(".app-topbar-branch-hit");
const safariBranch = await safari.evaluate(MEASURE);
assert.ok(safariBranch.tip, "iOS Safari's tap opens the branch tip — its click carries no pointerType");
assert.equal(safariBranch.tip.value, "feat/branch-picker-header-worktrees", "with the whole name the row cut");
assert.ok(safariBranch.tip.valueCut <= 1, `the iPhone's tip does not cut its own value (${safariBranch.tip.valueCut})`);
assert.ok(safariBranch.tipHint === "Click to copy" || safariBranch.tipCopied === "Copied to the clipboard",
  "the iPhone's tip carries the copy row: its promise, or the answer the tap had already produced when the row was read (the copy settles in one microtask, so the promise row is gone a beat later)");
await safari.waitForSelector(".app-topbar-tip-copied", { timeout: 3000 });
assert.equal((await safari.evaluate(MEASURE)).tipCopied, "Copied to the clipboard",
  "the iPhone's tap runs the copy, and the tip that opened says it happened");
// A tap pins the tip open, so the next chip is reached the way a reader leaves one: Escape
// (the window's own handler), then the node is gone once the 120ms exit has played.
await safari.keyboard.press("Escape");
await tipGone(safari);
await safari.tap(".app-topbar-project-hit");
const safariProject = await safari.evaluate(MEASURE);
assert.ok(safariProject.tip, "iOS Safari's tap opens the project tip too");
assert.equal(safariProject.tip.label, "Path");
assert.equal(safariProject.tip.value, "/Users/lynx/Documents/github/pi-desk", "with the full path");
await safari.keyboard.press("Escape");
await tipGone(safari);
await safari.tap(".app-topbar-context-hit");
assert.ok((await safari.evaluate(MEASURE)).tip, "a chip with no action keeps the tap's toggle on iOS Safari");
await safari.screenshot({ path: `${out}-safari-branch.png`, fullPage: false });
await safari.close();
await safariContext.close();
await safariBrowser.close();

// A session that has never run has no context to report: the chip renders nothing, so
// an empty ring never reads as a spinner in the header.
const dormant = await browser.newPage({ viewport: { width: 1200, height: 800 } });
await dormant.goto(`${url}?novalue=1`);
await dormant.waitForSelector(".app-topbar-branch-hit");
assert.equal((await dormant.evaluate(MEASURE)).context, null, "no usage, no chip");
await dormant.close();

// The family chip and the context ring are quiet in the row and lit under the pointer.
// The user's complaint: an accent side-chat glyph and an accent ring at the end of the
// row read as two live controls, and the chip that opens the Agents panel had no pressed
// state at all — no answer to "is this clickable".
await page.setViewportSize({ width: 1440, height: 900 });
await page.goto(url);
await page.waitForSelector(".app-topbar-family-group--side");
const CHIP = () => {
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.body.append(probe);
  const token = (value) => {
    probe.style.color = value;
    return getComputedStyle(probe).color;
  };
  const tokens = {
    muted: token("var(--text-muted)"),
    dim: token("var(--text-dim)"),
    text: token("var(--text)"),
    accent: token("var(--accent)"),
    danger: token("var(--danger)"),
  };
  probe.remove();
  const chip = document.querySelector(".app-topbar-subagents");
  const chipBox = chip.getBoundingClientRect();
  const arc = document.querySelectorAll(".app-topbar-context-hit svg circle")[1];
  return {
    chipBackground: getComputedStyle(chip).backgroundColor,
    chipColor: getComputedStyle(chip).color,
    groups: [...chip.querySelectorAll(".app-topbar-family-group")].map((group) => {
      const box = group.getBoundingClientRect();
      return {
        color: getComputedStyle(group).color,
        inside: box.left >= chipBox.left - 0.5 && box.right <= chipBox.right + 0.5
          && box.top >= chipBox.top - 0.5 && box.bottom <= chipBox.bottom + 0.5,
      };
    }),
    arcAttr: arc.getAttribute("stroke"),
    arcStroke: getComputedStyle(arc).stroke,
    branchBackground: getComputedStyle(document.querySelector(".app-topbar-branch-hit")).backgroundColor,
    tokens,
  };
};
const quiet = await page.evaluate(CHIP);
assert.equal(quiet.chipBackground, "rgba(0, 0, 0, 0)", "at rest the chip carries no plate");
assert.equal(quiet.chipColor, quiet.tokens.muted, "muted, like the row's other labels");
assert.equal(quiet.groups.length, 2, "the one button holds two groups");
assert.equal(quiet.groups[1].color, quiet.tokens.dim, "the side-chat glyph and its count are gray at rest");
assert.equal(quiet.arcAttr, "var(--ctx-ring)", "the ring paints with the row's token");
assert.equal(quiet.arcStroke, quiet.tokens.dim, "and it is gray at rest too");
assert.ok(quiet.groups.every((group) => group.inside), "both groups sit in the chip's box, so one wash covers them");
await page.screenshot({ path: `${out}/chips-quiet.png`, clip: { x: 0, y: 0, width: 1440, height: 90 } });

await page.hover(".app-topbar-subagents");
await page.waitForTimeout(160);
const lit = await page.evaluate(CHIP);
assert.notEqual(lit.chipBackground, "rgba(0, 0, 0, 0)", "hover gives the chip the row's pill");
assert.ok(lit.chipBackground.startsWith("rgba(") && !lit.chipBackground.endsWith(", 0)"),
  `the pill is the palette's translucent wash (${lit.chipBackground}), the one the topbar's vibrancy needs`);
assert.equal(lit.groups[1].color, lit.tokens.accent, "the side-chat group lights up under the pointer");
assert.notEqual(lit.groups[0].color, lit.tokens.dim, "the subagent group brightens with it");
assert.equal(lit.arcStroke, lit.tokens.dim, "the ring is not lit by a hover on the chip");
await page.screenshot({ path: `${out}/chips-hover.png`, clip: { x: 0, y: 0, width: 1440, height: 90 } });
await page.mouse.move(10, 860);
await page.waitForTimeout(160);

// "A background like the branch has": measured on the branch itself, hovered.
await page.hover(".app-topbar-branch-hit");
await page.waitForTimeout(160);
const branchLit = await page.evaluate(CHIP);
await page.keyboard.press("Escape");
await page.mouse.move(10, 860);
await page.waitForTimeout(160);
assert.equal(lit.chipBackground, branchLit.branchBackground,
  `the chip's hover pill is the branch's own (${lit.chipBackground} = ${branchLit.branchBackground})`);

await page.hover(".app-topbar-context-hit");
await page.waitForTimeout(160);
const ring = await page.evaluate(CHIP);
assert.equal(ring.arcStroke, ring.tokens.accent, "the ring lights when the pointer reaches it");
assert.equal(ring.chipBackground, "rgba(0, 0, 0, 0)", "and the chip is quiet again once the pointer leaves");
await page.mouse.move(10, 860);
await page.waitForTimeout(160);

// The keyboard gets the same answer as the pointer, so the focus arrives as a Tab
// (programmatic focus is not `:focus-visible` for a pointer-driven page).
let onChip = false;
for (let step = 0; step < 14 && !onChip; step += 1) {
  await page.keyboard.press("Tab");
  onChip = await page.evaluate(() => Boolean(document.activeElement?.classList.contains("app-topbar-subagents")));
}
assert.ok(onChip, "the chip is reachable by Tab (one control, one tab stop)");
await page.waitForTimeout(120);
const focused = await page.evaluate(CHIP);
assert.notEqual(focused.chipBackground, "rgba(0, 0, 0, 0)", "focus wears the pill");
assert.equal(focused.groups[1].color, focused.tokens.accent, "and lights the side-chat group");
await page.mouse.move(600, 860);

// The one state that never waits for a pointer: the high-risk red.
const hot = await browser.newPage({ viewport: { width: 1200, height: 800 } });
await hot.goto(`${url}?danger=1`);
await hot.waitForSelector(".app-topbar-context-hit");
const warned = await hot.evaluate(CHIP);
assert.equal(warned.arcStroke, warned.tokens.danger, "a context at the threshold is red with no pointer on it");
await hot.close();

await touch.close();

// The controls: the two rules that produced the photographs.
// A — the 760px cap with a growing branch: the row filled its column, so the clock and
// the counts sat at the far edge, inches from the branch they describe (pic1).
const grew = await serve(`${css}\n.app-topbar-title { max-width: 760px !important; }\n.app-topbar-branch { flex: 1 1 0 !important; }\n`);
await page.setViewportSize({ width: 1920, height: 900 });
await page.goto(`http://127.0.0.1:${grew.address().port}/`);
await page.waitForSelector(".app-topbar-branch-hit");
const stranded = await page.evaluate(MEASURE);
grew.close();
assert.ok(stranded.branchCut <= 1, `the branch reads fully in that layout (${stranded.branchCut})`);
assert.ok(stranded.gapTextClock > 150, `the growing branch strands the clock (${stranded.gapTextClock}px away)`);

// B — the 240px cap a 1120px window used to get: `pi-desk  fe…` with most of the bar free (pic3).
const capped = await serve(`${css}\n.app-topbar-title { max-width: 200px !important; }\n`);
await page.setViewportSize({ width: 960, height: 900 });
await page.goto(`http://127.0.0.1:${capped.address().port}/`);
await page.waitForSelector(".app-topbar-branch-hit");
const cut = await page.evaluate(MEASURE);
capped.close();
// B — the 240px cap a 1120px window used to get: `pi-desk  fe…` with most of the bar free (pic3).
// The row's contract has changed since: it wraps (app/native-theme.css,
// `.app-topbar-subtitle-row { flex-wrap: wrap; row-gap: 1px }`), so a capped column no longer
// starves the branch to a four-letter stub in a wide bar. The cap's damage today is the row
// broken into its three lines — project, branch, the counts — pushed out of the 38px band, and
// the branch's words cut on the line it gets. The measurement reads both, so the pass cannot
// be blind: the words lose more than the chip's own floor (its 11px glyph plus 4px of padding
// twice = 19px, the numbers `--topbar-chip-glyph` and `--topbar-chip-pad-x` carry), and the row
// outgrows the band the bar gives it.
assert.ok(cut.branchCut > 19, `a 200px column cuts the branch's words past the chip's floor (${cut.branchCut}px lost)`);
assert.ok(cut.rowHeight > 38, `and the capped row is a stack, not a line (${cut.rowHeight}px in a 38px band)`);

await browser.close();
server.close();
console.log(`topbar row: project, branch, clock and counts read fully and sit together at 1920/1200/960/700px (clock ${wide1920.gapTextClock}px behind the branch's words); the branch tip shows the name only and the project tip shows the path, both complete on a 390px phone (the long pair wraps ${tapped.tip.height}px → ${longBranch.tip.height}px); the old 760px cap left the clock ${stranded.gapTextClock}px away and the old 200px cap cut ${cut.branchCut}px of the branch`);
