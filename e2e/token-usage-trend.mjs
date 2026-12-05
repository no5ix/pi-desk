import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { compact, expectedPeriod, monthOf, weekOf } from "./token-usage-trend.data.mjs";

/**
 * The Tasks page token chart, measured in a browser with the app's own CSS.
 *
 * The feature's promise is that these bars *are* the calendar's period, so the
 * fixture is the calendar's toolbar wired to the chart's inputs, holding one
 * `view` and one `anchor` the way `components/tasks/TaskCalendar.tsx` does. The
 * claims that follow are all measurable:
 *
 *   - Week view is seven bars, Month view is one per day of the selected month
 *     (28, 29, 30, 31), and the arrows, Today and the Week/Month switch move the
 *     bars to the period the toolbar names — including a month a year back.
 *   - The summary row is that period's days added up, input and output apart.
 *   - A quiet day is a zero-height bar that keeps its date, and a day after
 *     today claims no tokens.
 *   - A hover names the whole date and the day's input, output and total, and
 *     the first and last columns' tooltips stay inside the card.
 *   - At a phone width a 30-day month labels days without overlapping them and
 *     the card does not widen the page.
 *   - Both themes paint two distinguishable segments.
 *   - A reply from a period the reader has left cannot replace the bars on
 *     screen: the older period is served slowly on purpose, and the chart still
 *     shows the period on screen.
 *
 * The last two probes put the broken shapes back (quiet bars display:none, a
 * plot that clips its tooltip) and require the measurement to see them, so the
 * assertions above cannot pass by being blind.
 */
const out = "test-results/token-usage-trend";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/token-usage-trend.fixture.jsx"],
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

function serve() {
  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js);
      return;
    }
    if (req.url === "/styles.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(css);
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** Everything the chart shows, read out of the live DOM. */
const MEASURE = () => {
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const bars = [...document.querySelectorAll(".task-usage-bar")];
  const labels = [...document.querySelectorAll(".task-usage-label-text")];
  const used = bars.find((bar) => !bar.classList.contains("is-empty"));
  const tip = document.querySelector(".task-usage-tip");
  const plot = document.querySelector(".task-usage-plot");
  return {
    viewport: window.innerWidth,
    docScrollWidth: document.documentElement.scrollWidth,
    barCount: bars.length,
    emptyBars: bars.filter((bar) => bar.classList.contains("is-empty")).length,
    futureBars: document.querySelectorAll(".task-usage-col.is-future").length,
    todayBars: document.querySelectorAll(".task-usage-col.is-today").length,
    heights: bars.map((bar) => ({
      input: Math.round(bar.querySelector(".task-usage-seg--input").getBoundingClientRect().height),
      output: Math.round(bar.querySelector(".task-usage-seg--output").getBoundingClientRect().height),
    })),
    aria: bars.map((bar) => bar.getAttribute("aria-label")),
    labelCount: labels.length,
    labels: labels.map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent.trim(), left: r.left, right: r.right, width: r.width };
    }),
    colWidth: bars.length ? Math.round(bars[0].getBoundingClientRect().width) : 0,
    totals: [...document.querySelectorAll(".task-usage-total dd")].map((el) => el.textContent.trim()),
    totalLabels: [...document.querySelectorAll(".task-usage-total dt")].map((el) => el.textContent.trim()),
    state: document.querySelector(".task-usage-state")?.textContent.trim() ?? null,
    loading: document.querySelector(".task-usage-bars")?.classList.contains("is-loading") ?? false,
    busy: document.querySelector(".task-usage")?.getAttribute("aria-busy") ?? null,
    card: box(document.querySelector(".task-usage")),
    plot: box(plot),
    plotOverflow: getComputedStyle(plot).overflow,
    tip: tip ? { text: tip.textContent.replace(/\s+/g, " ").trim(), box: box(tip) } : null,
    cardOverflow: getComputedStyle(document.querySelector(".task-usage")).overflow,
    segmentColors: used
      ? {
        input: getComputedStyle(used.querySelector(".task-usage-seg--input")).backgroundColor,
        output: getComputedStyle(used.querySelector(".task-usage-seg--output")).backgroundColor,
      }
      : null,
    rangeTitle: document.querySelector("[data-test='range']").textContent.trim(),
    weekPressed: document.querySelector("[data-test='week']").getAttribute("aria-pressed"),
    monthPressed: document.querySelector("[data-test='month']").getAttribute("aria-pressed"),
  };
};

/** A column's selector. A quiet day's bar has no height to hover, so the hover
 *  target is the column, which is what the component listens on. */
const barAt = (index) => `.task-usage-col:nth-child(${String(index + 1)})`;
const barLast = ".task-usage-col:last-child";

function startOfDayReal(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Labels are centred on their columns and spill past them, so the property that
 *  matters is the gap between two spilling labels, not a column's box. */
function collisions(labels) {
  const boxes = labels.filter((label) => label.width > 0).sort((a, b) => a.left - b.left);
  const hits = [];
  for (let index = 1; index < boxes.length; index += 1) {
    if (boxes[index].left < boxes[index - 1].right - 0.5) hits.push(`${boxes[index - 1].text}/${boxes[index].text}`);
  }
  return hits;
}

async function settle(page) {
  // The chart has answered for the period on screen: not busy, and it is either
  // drawing bars or saying the period is empty. A range change clears the payload
  // before the debounced read starts, and that silent interim — no data, not
  // busy, nothing drawn — is exactly the moment a measurement must not read.
  await page.waitForFunction(() => {
    const card = document.querySelector(".task-usage");
    const barsBox = document.querySelector(".task-usage-bars");
    if (!card || !barsBox) return false;
    if (barsBox.classList.contains("is-loading") || card.getAttribute("aria-busy") === "true") return false;
    const painted = [...document.querySelectorAll(".task-usage-bar")].some((el) => el.getBoundingClientRect().height > 0.5);
    return painted || Boolean(document.querySelector(".task-usage-state"));
  }, null, { timeout: 8000 });
  await page.waitForTimeout(80);
}

const server = await serve();
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
const today = new Date();
const week = weekOf(today);
const expectWeek = expectedPeriod(week);

try {
  for (const shape of [
    { name: "desktop", viewport: { width: 1440, height: 900 } },
    { name: "iphone", viewport: { width: 390, height: 844 } },
  ]) {
    const page = await browser.newPage({ viewport: shape.viewport, locale: "en-US", deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const url = (query) => `${base}?${query}`;

    // ---------- Week view: seven bars, the week's own days ----------
    await page.goto(url("view=week"), { waitUntil: "networkidle" });
    await page.waitForSelector(".task-usage-col");
    await settle(page);
    let m = await page.evaluate(MEASURE);
    const today = startOfDayReal(new Date());
    assert.equal(m.barCount, 7, `${shape.name}: Week view is seven bars, got ${m.barCount}`);
    assert.equal(m.labelCount, 7, `${shape.name}: a week labels all seven days, got ${m.labelCount}`);
    assert.equal(m.todayBars, 1, `${shape.name}: one bar is today`);
    assert.equal(m.emptyBars, expectWeek.zeroBars,
      `${shape.name}: a quiet day is a bar with nothing in it (${m.emptyBars} of ${expectWeek.zeroBars} expected)`);
    assert.equal(m.futureBars, expectWeek.futureBars, `${shape.name}: the days after today are marked future`);
    assert.deepEqual(m.totals, [compact(expectWeek.input), compact(expectWeek.output), compact(expectWeek.total)],
      `${shape.name}: the summary is the period's input, output and total (${m.totals.join(" / ")})`);
    assert.deepEqual(m.totalLabels, ["Input", "Output", "Total"],
      `${shape.name}: the summary names what each number is (${m.totalLabels.join(", ")})`);
    const quiet = m.heights.filter((bar) => bar.input === 0 && bar.output === 0).length;
    assert.equal(quiet, expectWeek.zeroBars, `${shape.name}: a quiet day draws a zero-height bar`);
    // Each segment paints its own share of the day. The regression this pins: a
    // column-flex segment keeps its flex-shrink default, so the output's explicit
    // percentage height ate the whole bar and shrank the input segment to zero —
    // every bar drew output-only while the summary counted the input.
    for (let index = 0; index < week.length; index += 1) {
      const day = week[index];
      const seed = day.getDate() % 5;
      if (seed === 0 || day.getTime() > today.getTime()) continue;
      const painted = m.heights[index];
      const bar = painted.input + painted.output;
      const expectOutput = Math.round((seed * 250 + 21) / (seed * 1250 + 1255) * bar);
      assert.ok(painted.input >= 2,
        `${shape.name}: the bar of ${m.aria[index]} paints its input segment (${painted.input}px of ${bar}px)`);
      assert.ok(Math.abs(painted.input - (bar - expectOutput)) <= 2,
        `${shape.name}: and its input is the day's input share (${painted.input}px, expected ${bar - expectOutput}px of ${bar}px)`);
      assert.ok(Math.abs(painted.output - expectOutput) <= 2,
        `${shape.name}: and its output share (${painted.output}px, expected ${expectOutput}px)`);
    }
    const tallest = m.heights.reduce((best, bar) => Math.max(best, bar.input + bar.output), 0);
    const plotted = Math.round(m.plot.height - 16);
    assert.ok(tallest > 0 && tallest <= plotted + 1,
      `${shape.name}: the busiest day fills the plot at most (${tallest}px of ${plotted}px)`);
    assert.ok(m.heights.every((bar) => bar.input + bar.output <= tallest + 1), `${shape.name}: bars are scaled to the period's maximum`);
    assert.ok(!m.loading && m.busy !== "true", `${shape.name}: a settled chart says so`);
    assert.ok(m.state === null, `${shape.name}: a period with usage shows no empty notice`);
    assert.ok(/tokens/.test(m.aria[1]), `${shape.name}: a bar's aria-label names its tokens (${m.aria[1]})`);

    // ---------- hover: the whole date and the day's three numbers ----------
    const centreIndex = 3;
    await page.hover(barAt(centreIndex));
    await page.waitForSelector(".task-usage-tip");
    m = await page.evaluate(MEASURE);
    const hovered = week[centreIndex];
    const fullDate = new Intl.DateTimeFormat("en-US", { weekday: "short", year: "numeric", month: "short", day: "numeric" }).format(hovered);
    const tokens = (value) => new Intl.NumberFormat("en-US").format(value);
    const seed = hovered.getDate() % 5;
    assert.ok(m.tip, `${shape.name}: a hover opens a tooltip`);
    assert.ok(m.tip.text.includes(fullDate), `${shape.name}: the tooltip names the whole date (${fullDate}) in "${m.tip.text}"`);
    if (seed === 0) {
      assert.ok(m.tip.text.includes("0"), `${shape.name}: a quiet day's tooltip says zero, plainly (${m.tip.text})`);
    } else {
      assert.ok(m.tip.text.includes(tokens(seed * 1000 + 1234)), `${shape.name}: the tooltip's input is the day's input (${m.tip.text})`);
      assert.ok(m.tip.text.includes(tokens(seed * 250 + 21)), `${shape.name}: and its output (${m.tip.text})`);
      assert.ok(m.tip.text.includes(tokens(seed * 1250 + 1255)), `${shape.name}: and the day's total (${m.tip.text})`);
    }
    assert.ok(m.tip.text.includes("Input") && m.tip.text.includes("Output") && m.tip.text.includes("Total"),
      `${shape.name}: and names all three numbers (${m.tip.text})`);
    assert.ok(m.tip.box.top >= m.plot.top - 0.5 && m.tip.box.bottom <= m.plot.bottom + 0.5,
      `${shape.name}: the tooltip is inside the plot's own box, so nothing can cut it (tip ${m.tip.box.top.toFixed(0)}–${m.tip.box.bottom.toFixed(0)} of plot ${m.plot.top.toFixed(0)}–${m.plot.bottom.toFixed(0)})`);
    assert.ok(m.tip.box.left >= m.card.left - 0.5 && m.tip.box.right <= m.card.right + 0.5,
      `${shape.name}: and inside the card horizontally (${m.tip.box.left.toFixed(0)}–${m.tip.box.right.toFixed(0)} of ${m.card.left.toFixed(0)}–${m.card.right.toFixed(0)})`);
    assert.ok(m.plotOverflow === "visible" && m.cardOverflow === "visible",
      `${shape.name}: neither the plot nor the card clips its overflow, so a tooltip has room (${m.plotOverflow} / ${m.cardOverflow})`);

    // The edge columns lean inward, so the card's own edge cannot cut a number.
    for (const [label, selector] of [["first", barAt(0)], ["last", barLast]]) {
      await page.hover(selector);
      await page.waitForSelector(".task-usage-tip");
      const edge = await page.evaluate(MEASURE);
      const card = edge.card;
      assert.ok(edge.tip.box.left >= card.left - 1 && edge.tip.box.right <= card.right + 1,
        `${shape.name}: the ${label} column's tooltip is inside the card (${edge.tip.box.left.toFixed(0)}–${edge.tip.box.right.toFixed(0)} of ${card.left.toFixed(0)}–${card.right.toFixed(0)})`);
    }

    // ---------- Month view: one bar per day of the month ----------
    await page.click("[data-test='month']");
    await settle(page);
    const currentMonth = monthOf(today);
    m = await page.evaluate(MEASURE);
    assert.equal(m.monthPressed, "true", `${shape.name}: the switch shows Month is on`);
    assert.equal(m.barCount, currentMonth.length,
      `${shape.name}: a month is ${currentMonth.length} bars, got ${m.barCount}`);
    assert.ok(m.labelCount <= m.barCount, `${shape.name}: labels never outnumber bars`);
    assert.deepEqual(collisions(m.labels), [], `${shape.name}: a month's labels do not overlap (${m.labels.map((l) => l.text).join(", ")})`);
    assert.equal(m.docScrollWidth, Math.min(m.docScrollWidth, m.viewport),
      `${shape.name}: a month does not widen the page (${m.docScrollWidth} in ${m.viewport})`);

    // Months of every length, a year back: no rolling window.
    for (const [anchor, days] of [["2026-2-15", 28], ["2026-4-15", 30], ["2026-3-15", 31], ["2025-11-15", 30], ["2028-2-15", 29]]) {
      await page.goto(url(`view=month&anchor=${anchor}`), { waitUntil: "networkidle" });
      await page.waitForSelector(".task-usage-col");
      await settle(page);
      const month = await page.evaluate(MEASURE);
      assert.equal(month.barCount, days, `${shape.name}: ${anchor} draws ${days} bars, got ${month.barCount}`);
      assert.deepEqual(collisions(month.labels), [], `${shape.name}: ${anchor}'s labels do not overlap`);
      assert.ok(month.docScrollWidth <= month.viewport, `${shape.name}: ${anchor} does not widen the page`);
    }

    // A period with no usage at all says so, and a future month claims nothing.
    await page.goto(url("view=month&anchor=2028-2-15"), { waitUntil: "networkidle" });
    await page.waitForSelector(".task-usage-col");
    await settle(page);
    const future = await page.evaluate(MEASURE);
    assert.equal(future.futureBars, 29, `${shape.name}: every day of a February that has not happened is future`);
    assert.equal(future.heights.filter((bar) => bar.input + bar.output > 0).length, 0,
      `${shape.name}: a future month draws no bars`);
    assert.deepEqual(future.totals, ["0", "0", "0"], `${shape.name}: and totals zero (${future.totals.join(" / ")})`);
    assert.ok(future.state && /No tokens/i.test(future.state), `${shape.name}: an empty period says so ("${future.state}")`);
    await page.hover(barAt(0));
    await page.waitForSelector(".task-usage-tip");
    const futureTip = await page.evaluate(MEASURE);
    assert.ok(/Not yet/i.test(futureTip.tip.text), `${shape.name}: a future day's tooltip claims nothing ("${futureTip.tip.text}")`);

    // ---------- navigation: the bars follow the toolbar, always ----------
    await page.goto(url("view=week"), { waitUntil: "networkidle" });
    await page.waitForSelector(".task-usage-col");
    await settle(page);
    const current = await page.evaluate(MEASURE);
    await page.click("[data-test='prev']");
    await settle(page);
    const prevWeek = weekOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 10));
    const expectPrev = expectedPeriod(prevWeek);
    m = await page.evaluate(MEASURE);
    assert.notEqual(m.rangeTitle, current.rangeTitle, `${shape.name}: Previous moved the period the chart titles`);
    assert.deepEqual(m.totals, [compact(expectPrev.input), compact(expectPrev.output), compact(expectPrev.total)],
      `${shape.name}: Previous moved the bars to the previous week (${m.totals.join(" / ")})`);

    await page.click("[data-test='next']");
    await settle(page);
    m = await page.evaluate(MEASURE);
    assert.deepEqual(m.totals, current.totals, `${shape.name}: Next came back to this week`);

    // Away and back over several periods, in Month view.
    await page.click("[data-test='month']");
    await settle(page);
    await page.click("[data-test='prev']");
    await settle(page);
    const lastMonth = monthOf(new Date(today.getFullYear(), today.getMonth() - 1, 15));
    m = await page.evaluate(MEASURE);
    assert.equal(m.barCount, lastMonth.length,
      `${shape.name}: a month back draws that month (${lastMonth.length} bars), got ${m.barCount}`);
    const expectLast = expectedPeriod(lastMonth);
    assert.deepEqual(m.totals, [compact(expectLast.input), compact(expectLast.output), compact(expectLast.total)],
      `${shape.name}: and its totals (${m.totals.join(" / ")})`);
    await page.click("[data-test='today']");
    await settle(page);
    m = await page.evaluate(MEASURE);
    const expectThisMonth = expectedPeriod(monthOf(today));
    assert.equal(m.barCount, currentMonth.length, `${shape.name}: Today returned the month`);
    assert.deepEqual(m.totals, [compact(expectThisMonth.input), compact(expectThisMonth.output), compact(expectThisMonth.total)],
      `${shape.name}: Today returned its numbers`);

    // Week/Month switched on the same anchor: same period, different bars.
    await page.click("[data-test='week']");
    await settle(page);
    m = await page.evaluate(MEASURE);
    assert.equal(m.barCount, 7, `${shape.name}: Week from a month anchor is that anchor's seven days`);

    // ---------- themes: two segments, distinguishable in both ----------
    const themes = [];
    for (const theme of ["light", "dark"]) {
      await page.evaluate((name) => {
        document.documentElement.classList.toggle("dark", name === "dark");
      }, theme);
      await page.waitForTimeout(40);
      const painted = await page.evaluate(MEASURE);
      themes.push({ theme, ...painted.segmentColors });
      assert.ok(painted.segmentColors.input !== painted.segmentColors.output,
        `${shape.name}/${theme}: input and output are painted in different colours`);
      for (const [key, colour] of Object.entries(painted.segmentColors)) {
        assert.match(colour, /rgb\(/, `${shape.name}/${theme}: the ${key} segment is painted (${colour})`);
        assert.ok(!/rgba\([^)]+,\s*0\)/.test(colour), `${shape.name}/${theme}: the ${key} segment is not transparent (${colour})`);
      }
      await page.screenshot({ path: `${out}/${shape.name}-${theme}.png`, fullPage: false });
    }
    assert.notEqual(themes[0].input, themes[1].input, `${shape.name}: the dark theme repaints the segments`);
    await page.evaluate(() => document.documentElement.classList.remove("dark"));

    // ---------- a dense month at this width: labels thin, page does not widen ----------
    await page.click("[data-test='month']");
    await settle(page);
    m = await page.evaluate(MEASURE);
    assert.ok(m.labelCount <= m.barCount, `${shape.name}: a dense month's labels thin out (${m.labelCount} labels over ${m.barCount} days)`);
    assert.deepEqual(collisions(m.labels), [], `${shape.name}: every label a dense month shows is readable (${m.labels.map((l) => l.text).join(", ")})`);
    assert.ok(m.docScrollWidth <= m.viewport, `${shape.name}: a 30-day month at ${shape.viewport.width}px does not widen the page`);
    assert.ok(m.colWidth >= 6, `${shape.name}: a bar is still a bar at this width (${m.colWidth}px)`);
    const sorted = m.labels.filter((label) => label.width > 0);
    for (let index = 1; index < sorted.length; index += 1) {
      assert.ok(sorted[index].left >= sorted[index - 1].left - 0.5,
        `${shape.name}: labels go left to right in day order`);
    }

    // ---------- the probes that prove the measurement is not blind ----------
    const blind = await page.evaluate(async () => {
      const drawn = () => [...document.querySelectorAll(".task-usage-bar")]
        .filter((el) => getComputedStyle(el).display !== "none").length;
      const rendered = () => document.querySelectorAll(".task-usage-bar").length;
      const before = drawn();
      const style = document.createElement("style");
      style.textContent = ".task-usage-bar.is-empty { display: none !important; }";
      document.head.append(style);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const hidden = drawn();
      style.remove();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { before, hidden, back: drawn(), rendered: rendered() };
    });
    assert.equal(blind.rendered, m.barCount, `${shape.name}: every day of the period is a bar, quiet ones included`);
    assert.ok(blind.hidden < blind.before,
      `${shape.name}: the quiet days are drawn columns, not gaps in the sequence (${blind.before} columns, ${blind.hidden} with the quiet ones suppressed)`);
    assert.equal(blind.back, blind.before, `${shape.name}: and the probe leaves the chart as it found it`);

    const tips = await page.evaluate(async () => {
      const hoverFirst = async () => {
        const bar = document.querySelector(".task-usage-col:first-child .task-usage-bar");
        bar.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        bar.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return document.querySelector(".task-usage-tip");
      };
      const open = await hoverFirst();
      const tip = open ? open.getBoundingClientRect() : null;
      const plot = document.querySelector(".task-usage-plot").getBoundingClientRect();
      const card = document.querySelector(".task-usage").getBoundingClientRect();
      const inside = tip ? tip.top >= plot.top - 0.5 && tip.bottom <= plot.bottom + 0.5 && tip.left >= card.left - 0.5 : false;

      // The shape the fix replaced: a tooltip that rises out of the plot over the
      // bar, and an edge column's tooltip centred on its own bar.
      const style = document.createElement("style");
      style.textContent = `
        .task-usage-tip { top: auto !important; bottom: calc(100% + 8px) !important; }
        .task-usage-tip.is-start { left: 50% !important; transform: translateX(-50%) !important; }
      `;
      document.head.append(style);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const again = document.querySelector(".task-usage-tip");
      const old = again ? again.getBoundingClientRect() : null;
      const escapedVertically = old ? old.top < plot.top - 0.5 : true;
      const escapedHorizontally = old ? old.left < card.left - 0.5 : true;
      style.remove();
      return { hadTip: Boolean(tip), inside, escapedVertically, escapedHorizontally, tipTop: tip?.top ?? null, plotTop: plot.top };
    });
    assert.ok(tips.hadTip, `${shape.name}: a pointer over a bar opens the tooltip`);
    assert.ok(tips.inside, `${shape.name}: the first column's tooltip is inside the plot and the card (tip top ${tips.tipTop?.toFixed(0)}, plot top ${tips.plotTop.toFixed(0)})`);
    assert.ok(tips.escapedVertically,
      `${shape.name}: a tooltip that rises over its bar leaves the plot, which is the shape the card cannot clip`);
    assert.ok(tips.escapedHorizontally,
      `${shape.name}: a centred tooltip on the first column hangs outside the card, which is the shape the inward lean prevents`);

    // ---------- a late reply for a period the reader left ----------
    const stale = await browser.newPage({ viewport: shape.viewport, locale: "en-US" });
    stale.on("pageerror", (error) => errors.push(`stale:${String(error)}`));
    await stale.goto(url("view=week&latency=900"), { waitUntil: "networkidle" });
    await stale.waitForSelector(".task-usage-col");
    await settle(stale);
    const here = await stale.evaluate(MEASURE);
    // Back a week (served slowly on purpose), then forward again (served fast):
    // the slow reply for the week that was on screen lands last.
    await stale.click("[data-test='prev']");
    await stale.waitForTimeout(120);
    await stale.click("[data-test='next']");
    await settle(stale);
    await stale.waitForTimeout(900);
    const after = await stale.evaluate(MEASURE);
    assert.deepEqual(after.totals, here.totals,
      `${shape.name}: a late reply for the week the reader left cannot replace these bars (${after.totals.join(" / ")})`);
    await stale.close();

    assert.deepEqual(errors, [], `${shape.name}: the chart rendered without a page error (${errors.join(" | ")})`);
    await page.goto(url("view=week"), { waitUntil: "networkidle" });
    await settle(page);
    await page.screenshot({ path: `${out}/${shape.name}-week.png` });
    await page.click("[data-test='month']");
    await settle(page);
    await page.screenshot({ path: `${out}/${shape.name}-month.png` });
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

console.log(`the Tasks page token chart draws the calendar's period, week and month, with tooltips, totals, empty days and no stale replies — ${out}`);
