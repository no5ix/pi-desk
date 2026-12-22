/**
 * The Resource dashboard, in a browser, with the app's own CSS and a snapshot the page cannot invent.
 *
 * The dashboard's promises are visual, and a source-text test cannot see them:
 *
 *   - A metric the app does not collect renders as the unavailable mark with its reason, and nothing
 *     marked missing prints a `0`. The fixture's machine reports used/free/percent as unavailable
 *     (the macOS shape), and watched paths is a metric the app does not collect at all.
 *   - The system, web and runtime scopes are three cards with three sources, and the two RSS figures
 *     are the two processes' own numbers — the page never merges them into one total.
 *   - An estimate carries a mark in the figure, and its state chip is a word, not a protocol enum.
 *   - Each chart series is its own path, and a series with a hole is drawn as **two** segments: a
 *     missing sample is a gap, not a slope.
 *   - The pressure banner carries the monitor's level and names the resource that tripped.
 *   - The architecture section draws the OS processes as boxes, the logical services as chips with
 *     no pid, the sandbox as a labelled boundary, and an idle executor with no pid and no counters;
 *     a click on an executor opens its session and generation detail.
 *   - The page paints with the app's tokens, in light and in dark.
 *   - At a phone width the page fits, keeps every card and chart, and stays reachable.
 *   - Closing the page stops its polling.
 */
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

const out = "test-results/resources-dashboard";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/resources-dashboard.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (
  await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map((path) => readFile(path, "utf8")))
).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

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

/** Everything the page shows, read out of the live DOM. Plain JS: it runs in the browser. */
const MEASURE = () => {
  const text = (el) => (el ? (el.textContent ?? "").replace(/\s+/g, " ").trim() : null);
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  /** The value a token paints with, in the same form the computed styles report it in. */
  const probe = (property, use) => {
    const el = document.createElement("div");
    el.style[use] = `var(${property})`;
    document.body.appendChild(el);
    const value = getComputedStyle(el)[use];
    el.remove();
    return value;
  };
  const view = document.querySelector(".res-view");
  const figuresOf = (scope) =>
    Object.fromEntries(
      [...scope.querySelectorAll(".res-metric")].map((item) => [
        text(item.querySelector(".res-metric-label")),
        text(item.querySelector(".res-metric-value")),
      ]),
    );
  const figuresByLabel = {};
  for (const card of document.querySelectorAll(".res-card")) Object.assign(figuresByLabel, figuresOf(card));
  for (const row of document.querySelectorAll(".res-row")) {
    figuresByLabel[text(row.querySelector(".res-row-label")) ?? ""] = text(row.querySelector(".res-row-value"));
  }
  const paths = [...document.querySelectorAll(".res-chart-line")].map((path) => ({
    segments: (path.getAttribute("d") ?? "").split("M").filter((part) => part.trim().length > 0).length,
    stroke: getComputedStyle(path).stroke,
  }));
  const arch = {
    legend: [...document.querySelectorAll(".res-arch-legend-item")].map(text),
    zoneTitle: text(document.querySelector(".res-arch-zone-title")),
    nodeTitles: [...document.querySelectorAll(".res-arch-node-title")].map(text),
    services: [...document.querySelectorAll(".res-arch-service")].map(text),
    executorCards: [...document.querySelectorAll(".res-arch-executors .res-arch-node")].map((n) => ({
      pid: text(n.querySelector(".res-arch-node-pid")),
      status: text(n.querySelector(".res-arch-node .res-status")),
    })),
    treeRows: [...document.querySelectorAll(".res-tree-row")].map((row) => ({
      name: text(row.querySelector(".res-tree-name")),
      pid: text(row.querySelectorAll(".res-tree-pid")[0]),
      ppid: text(row.querySelectorAll(".res-tree-pid")[1]),
      cpu: text(row.querySelectorAll(".res-tree-num")[0]),
      rss: text(row.querySelectorAll(".res-tree-num")[1]),
    })),
    totals: [...document.querySelectorAll(".res-arch-total")].map((el) => ({
      name: text(el.querySelector("b")),
      value: text(el.querySelector("span")),
    })),
    steps: [...document.querySelectorAll(".res-arch-steps li")].map(text),
    points: [...document.querySelectorAll(".res-arch-points li")].map(text),
  };
  const values = [...document.querySelectorAll(".res-metric-value, .res-row-value")];
  return {
    viewport: window.innerWidth,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    view: box(view),
    sections: [...document.querySelectorAll(".res-section-title")].map(text),
    cards: [...document.querySelectorAll(".res-card")].map((card) => ({
      title: text(card.querySelector(".res-card-title")),
      scope: text(card.querySelector(".res-card-scope")),
      figures: figuresOf(card),
      background: getComputedStyle(card).backgroundColor,
      border: getComputedStyle(card).borderColor,
      rows: card.querySelectorAll(".res-row").length,
      metrics: card.querySelectorAll(".res-metric").length,
      hasHead: card.querySelector(".res-card-head") !== null,
    })),
    figures: values.map(text),
    figuresByLabel,
    missingMetrics: [...document.querySelectorAll(".res-metric--missing")].map((el) => ({
      label: text(el.querySelector(".res-metric-label")),
      value: text(el.querySelector(".res-metric-value")),
      title: el.getAttribute("title"),
    })),
    missingRows: [...document.querySelectorAll(".res-row--missing")].map((row) => ({
      label: text(row.querySelector(".res-row-label")),
      value: text(row.querySelector(".res-row-value")),
      note: text(row.querySelector(".res-row-note")),
    })),
    stateChips: [...document.querySelectorAll(".res-metric-state")].map(text),
    estimated: values.filter((el) => (el.textContent ?? "").includes("≈")).length,
    bars: [...document.querySelectorAll(".res-bar")].map((el) => ({
      missing: el.classList.contains("res-bar--missing"),
      fill: el.querySelector(".res-bar-fill")?.getAttribute("style") ?? null,
    })),
    paths,
    swatches: [...document.querySelectorAll(".res-legend-swatch")].map((el) => getComputedStyle(el).backgroundColor),
    axis: [...document.querySelectorAll(".res-chart-tick")].map(text),
    chartBoxes: [...document.querySelectorAll(".res-chart")].map(box),
    chartTitles: [...document.querySelectorAll(".res-chart-title")].map(text),
    legend: [...document.querySelectorAll(".res-legend-row")].map(text),
    tableRows: [...document.querySelectorAll(".res-table-row")].length,
    pressure: text(document.querySelector(".res-pressure")),
    pressureLevel: text(document.querySelector(".res-pressure-level")),
    pressureClass: document.querySelector(".res-pressure")?.className ?? null,
    pressureReasons: [...document.querySelectorAll(".res-pressure-reason")].map(text),
    meta: text(document.querySelector(".res-meta")),
    arch,
    cardNotes: [...document.querySelectorAll(".res-card-note")].map(text),
    close: box(document.querySelector(".res-button--stop")),
    rangeSelect: box(document.querySelector(".res-range-select")),
    sampleButton: box(document.querySelector(".res-header-row--actions .res-button:not(.res-button--stop)")),
    overflowY: getComputedStyle(view).overflowY,
    status: box(document.querySelector(".res-header-status")),
    header: box(document.querySelector(".res-header")),
    stamp: box(document.querySelector(".res-header .res-chip")),
    stampText: text(document.querySelector(".res-header .res-chip")),
    ink: {
      view: getComputedStyle(view).backgroundColor,
      viewToken: probe("--bg", "backgroundColor"),
      figure: getComputedStyle(document.querySelector(".res-metric-value")).color,
      textToken: probe("--text", "color"),
      dimToken: probe("--text-dim", "color"),
      series: paths.map((path) => path.stroke),
      seriesTokens: ["--res-series-web-rss", "--res-series-web-heap", "--res-series-web-external", "--res-series-runtime-rss", "--res-series-system-used"].map((name) => probe(name, "stroke")),
    },
  };
};

const server = await serve();
const port = server.address().port;
const browser = await chromium.launch();
const failures = [];
function check(name, ok, detail) {
  if (!ok) failures.push(`${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
}
const cardByTitle = (measure, pattern) => measure.cards.find((card) => pattern.test(card.title ?? ""));
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".res-chart-line", { timeout: 15_000 });
  const desktop = await page.evaluate(MEASURE);

  // --- an uncollected metric never reads as a zero -------------------------------------------
  check("the page renders its sections and its cards", desktop.sections.length >= 6 && desktop.cards.length >= 4, {
    sections: desktop.sections,
    cards: desktop.cards.length,
  });
  check("the machine's used, available and used-% are unavailable marks",
    desktop.figuresByLabel.used === "—" && desktop.figuresByLabel.available === "—" && desktop.figuresByLabel["used %"] === "—",
    desktop.figuresByLabel);
  check("nothing marked missing prints a zero, and each carries its source in its title",
    desktop.missingMetrics.length >= 3
      && desktop.missingMetrics.every((item) => item.value === "—" && (item.title ?? "").length > 4),
    desktop.missingMetrics);
  check("watched paths is an unavailable row that says why it is not collected",
    desktop.missingRows.some((row) => /watched paths/i.test(row.label ?? "") && row.value === "—" && /file-watch-registry/.test(row.note ?? "")),
    desktop.missingRows);
  check("an estimate carries its mark in the figure",
    desktop.estimated >= 1 && (desktop.figuresByLabel["loaded transcript bytes"] ?? "").startsWith("≈"),
    { estimated: desktop.estimated, loaded: desktop.figuresByLabel["loaded transcript bytes"] });
  check("a state chip is a word, not a protocol enum",
    desktop.stateChips.every((chip) => /^(estimate|at least|measured|not collected)$/.test(chip ?? "")),
    desktop.stateChips);
  check("a bar exists only for a percentage that exists",
    desktop.bars.some((bar) => bar.missing) && desktop.bars.some((bar) => !bar.missing && /%/.test(bar.fill ?? "")),
    desktop.bars);

  // --- three scopes, three cards, three sources; nothing summed -------------------------------
  const systemCard = cardByTitle(desktop, /System memory/);
  const webCard = cardByTitle(desktop, /Next\.js server/);
  const runtimeCard = cardByTitle(desktop, /Pi runtime/);
  check("the system, web and runtime scopes are three separate cards",
    Boolean(systemCard) && Boolean(webCard) && Boolean(runtimeCard),
    desktop.cards.map((card) => card.title));
  check("the web card carries this process's own counters",
    webCard.figures.RSS === "312 MB" && webCard.figures["heap used"] === "96.0 MB"
      && webCard.figures["heap total"] === "128 MB" && webCard.figures.external === "40.0 MB"
      && webCard.figures.arrayBuffers === "12.0 MB",
    webCard.figures);
  check("the runtime card carries the runtime's own RSS, and the page never merges the two",
    runtimeCard.figures.RSS === "512 MB" && webCard.figures.RSS === "312 MB",
    { web: webCard.figures.RSS, runtime: runtimeCard.figures.RSS });
  check("the system card reports the machine's total and nothing of the process",
    systemCard.figures.total === "32.00 GB" && systemCard.figures.used === "—",
    systemCard.figures);
  check("every card with a head names the scope its numbers come from, and the scope names a process",
    desktop.cards.every((card) => !card.hasHead || (card.title ?? "").length > 2)
      && desktop.cards.filter((card) => card.hasHead).every((card) => (card.scope ?? "").length > 3)
      && desktop.cards.filter((card) => /pid|this page|totalmem/i.test(card.scope ?? "")).length >= 4
      && desktop.cards.filter((card) => !card.hasHead).every((card) => card.rows + card.metrics > 0),
    desktop.cards.map((card) => [card.title, card.scope, card.hasHead]));
  check("a card states the summing rule it obeys",
    desktop.cardNotes.some((note) => /not parts of one total/i.test(note ?? "")), desktop.cardNotes);
  check("the meta line names the pid and the sample count",
    /pid 4,?242/.test(desktop.meta ?? "") && /samples/.test(desktop.meta ?? ""), desktop.meta);
  check("the budget row is in megabytes, the unit the setting is written in",
    desktop.figuresByLabel["managed-memory budget"] === "1,024 MB",
    desktop.figuresByLabel["managed-memory budget"]);

  // --- the chart: separate series, and a real gap where the history has a hole -----------------
  check("each series is its own path", desktop.paths.length >= 4, desktop.paths.length);
  check("a series with a hole is drawn as two segments, not one slope",
    desktop.paths.some((path) => path.segments >= 2), desktop.paths.map((path) => path.segments));
  check("the series inks are distinguishable", new Set(desktop.ink.series).size >= 2, desktop.ink.series);
  check("the legend swatches carry the series inks", new Set(desktop.swatches).size >= 2, desktop.swatches);
  check("the axis labels carry a unit", desktop.axis.some((label) => /(MB|GB)\b/.test(label ?? "")), desktop.axis);
  check("a chart's title names the processes it belongs to",
    desktop.chartTitles.filter((title) => /Next\.js|runtime/i.test(title ?? "")).length >= 2, desktop.chartTitles);
  check("the legend names every series", desktop.legend.length >= desktop.paths.length, {
    legend: desktop.legend.length,
    paths: desktop.paths.length,
  });
  check("the runtime's retention rows and the cache rows are tables, not prose",
    desktop.tableRows >= 4, desktop.tableRows);

  // --- the architecture section: processes, services, the sandbox, the totals ---------------
  check("the architecture legend names the four visual ideas",
    desktop.arch.legend.length === 4 && desktop.arch.legend.some((l) => /OS process/.test(l)) && desktop.arch.legend.some((l) => /never a PID/.test(l)),
    desktop.arch.legend);
  check("the sandbox zone is labelled as the boundary it is",
    /Seatbelt/.test(desktop.arch.zoneTitle ?? ""), desktop.arch.zoneTitle);
  check("the diagram boxes are the OS processes",
    ["Web server", "Pi runtime", "Child launcher"].every((title) => desktop.arch.nodeTitles.includes(title)),
    desktop.arch.nodeTitles);
  check("services are chips with names and counts, never a pid",
    desktop.arch.services.length >= 8 && desktop.arch.services.every((s) => !/pid \d/.test(s)),
    desktop.arch.services);
  check("an idle executor prints no pid and no counters",
    desktop.arch.executorCards.some((c) => /pid —/.test(c.pid ?? "") && /idle/.test(c.status ?? "")),
    desktop.arch.executorCards);
  check("the tree links a brokered Git command to the launcher by ppid",
    desktop.arch.treeRows.some((r) => /Git broker command/.test(r.name ?? "") && r.ppid === "777"),
    desktop.arch.treeRows);
  check("the tree's numbers are real figures, not zeros", desktop.arch.treeRows.every((r) => r.cpu !== "0 B" && r.rss !== "0 B"), desktop.arch.treeRows);
  check("the accounting prints four families and names the application total",
    desktop.arch.totals.length === 4
      && /application total/i.test(desktop.arch.totals[3].name ?? "")
      && desktop.arch.totals[3].value.includes("610 MB"),
    desktop.arch.totals);
  check("the lifecycle explains all five stages", desktop.arch.steps.length === 5, desktop.arch.steps.length);
  check("the isolation notes state the platform rule", desktop.arch.points.some((p) => /macOS-only/.test(p ?? "")), desktop.arch.points);

  // A click on the executor box opens its detail: session, generation, sandbox, work counts.
  await page.click(".res-arch-executors .res-arch-node");
  const detail = await page.evaluate(() => {
    const el = document.querySelector(".res-arch-detail");
    return {
      open: Boolean(el),
      rows: el ? [...el.querySelectorAll(".res-arch-detail-rows span")].map((s) => (s.textContent ?? "").replace(/\s+/g, " ").trim()) : [],
    };
  });
  check("clicking the executor opens its session and generation detail",
    detail.open
      && detail.rows.some((r) => r.startsWith("session") && r.includes("aaaaaaaa"))
      && detail.rows.some((r) => r.startsWith("generation") && r.includes("9f2c1a44"))
      && detail.rows.some((r) => /commands running1/.test(r)),
    detail);

  // --- pressure: the banner is the monitor's level and names the resource ---------------------
  check("the banner carries the critical band", /Critical/.test(desktop.pressureLevel ?? ""), desktop.pressureLevel);
  check("the banner names the resource that tripped",
    desktop.pressureReasons.some((reason) => /buffered in SSE/i.test(reason ?? "")), desktop.pressureReasons);
  check("the banner explains what that band means", /backlog limit/.test(desktop.pressure ?? ""), desktop.pressure);
  check("the page wears the band it was given", /--critical/.test(desktop.pressureClass ?? ""), desktop.pressureClass);

  // --- layout: the page fits, and nothing is clipped ------------------------------------------
  check("the page fits the 1440 viewport", !desktop.bodyOverflowX && desktop.view.width <= desktop.viewport, desktop.view);
  check("the stop control is inside the page box",
    desktop.close.right <= desktop.view.right + 1 && desktop.close.left >= desktop.view.left,
    { close: desktop.close, view: desktop.view });

  // The reading's stamp — the polling's word and the moment of the last beat — is the header's
  // upper-right corner. The reader's own clock cannot say this page's age: a backgrounded tab stops
  // polling, and a monitor that stopped answering keeps its last good snapshot on screen.
  check("the reading's stamp is the header's upper-right corner",
    desktop.stamp.right >= desktop.header.right - 2 && desktop.stamp.top <= desktop.header.top + 2,
    { stamp: desktop.stamp, header: desktop.header, stampText: desktop.stampText });
  check("the stamp says the reading's state in the page's own word",
    /live|reading|stale|paused/.test(desktop.stampText ?? ""), desktop.stampText);

  // The range control is the Sample button's width, **doubled** — the ratio the reader asked for, read
  // off the live boxes (the page measures the button and publishes the token the sheet doubles), so this
  // is the ratio in pixels and not a number copied out of the stylesheet.
  check("the range control is exactly twice the Sample button",
    desktop.sampleButton.width > 0 && Math.abs(desktop.rangeSelect.width - desktop.sampleButton.width * 2) <= 2,
    { range: desktop.rangeSelect.width, sample: desktop.sampleButton.width });

  // The page opens short — the header over a "reading the meters" line — and is long the moment the
  // first sample lands, so a bar that takes layout space would arrive by itself and take its width
  // out of every row. It is never allowed to arrive: `overflow-y: scroll` holds the bar's space from
  // the first render, so the page's box is one width with a thumb and without one. (A
  // `scrollbar-gutter: stable` reservation is what this page shipped before, and the desktop app's
  // WebKit reports that property as supported while reserving nothing for a `::-webkit-scrollbar`
  // bar — every row stepped ~8px left when the first sample landed.)
  const scrollbar = await page.evaluate(() => {
    const view = document.querySelector(".res-view");
    const status = document.querySelector(".res-header-status");
    const box = () => ({ width: view.clientWidth, left: status.getBoundingClientRect().left, right: status.getBoundingClientRect().right });
    const previous = view.style.overflowY;
    view.style.overflowY = "hidden";
    const barless = box();
    view.style.overflowY = "scroll";
    const barred = box();
    view.style.overflowY = previous;
    return {
      overflowY: getComputedStyle(view).overflowY,
      barless,
      barred,
      dx: barred.left - barless.left,
      rightDx: barred.right - barless.right,
    };
  });
  check("the page holds its scrollbar from the first render, so its rows never step sideways",
    scrollbar.overflowY === "scroll" && scrollbar.dx === 0 && scrollbar.rightDx === 0 && scrollbar.barless.width === scrollbar.barred.width,
    scrollbar);
  check("no page error and no console error", errors.length === 0, errors);

  // --- the page paints with the app's tokens, in light and in dark -----------------------------
  check("the page and its figures paint the app's tokens",
    desktop.ink.view === desktop.ink.viewToken && desktop.ink.figure === desktop.ink.textToken, desktop.ink);
  check("the five chart series inks are five distinct tokens",
    desktop.ink.seriesTokens.filter(Boolean).length === 5 && new Set(desktop.ink.seriesTokens).size === 5,
    desktop.ink.seriesTokens);
  const darkPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await darkPage.goto(`http://127.0.0.1:${port}/?theme=dark`, { waitUntil: "domcontentloaded" });
  await darkPage.waitForSelector(".res-chart-line", { timeout: 15_000 });
  const dark = await darkPage.evaluate(MEASURE);
  check("the dark page paints different ink than the light page",
    dark.ink.figure !== desktop.ink.figure && dark.ink.view !== desktop.ink.view,
    { dark: dark.ink, light: desktop.ink });
  check("the dark page paints its own series inks",
    dark.ink.seriesTokens.join() !== desktop.ink.seriesTokens.join()
      && new Set(dark.ink.seriesTokens).size === 5,
    { dark: dark.ink.seriesTokens, light: desktop.ink.seriesTokens });
  check("the dark page renders the same figures", dark.figures.length === desktop.figures.length, {
    dark: dark.figures.length,
    light: desktop.figures.length,
  });

  // --- a phone: the page stacks and never widens the document ---------------------------------
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await phone.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await phone.waitForSelector(".res-chart-line", { timeout: 15_000 });
  const small = await phone.evaluate(MEASURE);
  check("the phone page does not widen the document", !small.bodyOverflowX, { view: small.view, doc: small.docScrollWidth });
  check("the phone page keeps every card and every chart",
    small.cards.length === desktop.cards.length && small.chartBoxes.length === desktop.chartBoxes.length,
    { cards: small.cards.length, charts: small.chartBoxes.length });
  check("the phone charts fit the viewport", small.chartBoxes.every((box) => box.width <= small.viewport && box.left >= 0), small.chartBoxes);
  check("the phone's stop control is reachable", small.close.width >= 28 && small.close.height >= 24, small.close);
  // The corner is the phone's reading too: the sheet pushes the stamp to the right edge of its own line
  // when the header's boxes stack.
  check("the phone keeps the stamp on the corner", small.stamp.right >= small.header.right - 2, { stamp: small.stamp, header: small.header });
  check("the phone renders the same unavailable marks", small.figuresByLabel.used === "—", small.figuresByLabel);
  check("the phone keeps the architecture section: the zone, the tree, the accounting",
    /Seatbelt/.test(small.arch.zoneTitle ?? "") && small.arch.treeRows.length === desktop.arch.treeRows.length && small.arch.totals.length === 4,
    { zone: small.arch.zoneTitle, tree: small.arch.treeRows.length, totals: small.arch.totals.length });

  // --- Stop stops the polling and keeps the page; Resume starts it; unmount releases it ---------
  const polling = await page.evaluate(async () => {
    const beats = window.__beats;
    const stop = document.querySelector(".res-button--stop");
    const before = beats.length;
    stop.click();
    const atStop = beats.length;
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const stopped = {
      after: beats.length,
      onScreen: document.querySelector(".res-view") !== null,
      pressed: document.querySelector(".res-button--stop").getAttribute("aria-pressed"),
      label: document.querySelector(".res-button--stop").textContent,
      chip: document.querySelector(".res-header .res-chip")?.textContent ?? null,
      figures: document.querySelectorAll(".res-metric-value").length,
    };
    document.querySelector(".res-button--stop").click();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const resumed = { label: document.querySelector(".res-button--stop").textContent, beats: beats.length };
    window.__unmount();
    const atUnmount = beats.length;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return { before, atStop, stopped, resumed, atUnmount, afterUnmount: beats.length };
  });
  check("the page polled while it was open", polling.before >= 2, polling);
  check("Stop stops the polling", polling.stopped.after === polling.atStop, polling);
  check("Stop keeps the page and every figure on it", polling.stopped.onScreen && polling.stopped.figures > 0, polling.stopped);
  // Both boxes say the state: the switch that set it, and the stamp in the corner that carries the
  // reading's age.
  check("the switch says what state the page is in",
    polling.stopped.pressed === "true" && /Resume/.test(polling.stopped.label ?? "") && /paused/.test(polling.stopped.chip ?? ""),
    polling.stopped);
  check("Resume starts the polling again", polling.resumed.beats > polling.atStop && /Stop/.test(polling.resumed.label ?? ""), polling.resumed);
  check("unmounting the page releases its polling", polling.afterUnmount === polling.atUnmount, polling);
  // --- the chart's range: a window over the history, and never a new sample ---------------------
  // The page's own judgement: the range select changes what the chart plots and nothing else. It
  // reads a wider window, it never asks the server to sample the meters, it leaves the polling on the
  // same 15 s beat, and while the reader has stopped the page it asks for nothing at all.
  const rangePage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await rangePage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await rangePage.waitForSelector(".res-chart-line", { timeout: 15_000 });
  const range = await rangePage.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const pick = async (label) => {
      document.querySelector(".res-range-select").click();
      await wait(250);
      const option = [...document.querySelectorAll('[role="option"]')].find((entry) => label.test(entry.textContent ?? ""));
      const stamp = Date.now();
      option?.click();
      await wait(1200);
      return { option: Boolean(option), stamp };
    };
    const summary = () => {
      const snapshots = window.__requests.filter((entry) => entry.path === "snapshot");
      const histories = window.__requests.filter((entry) => entry.path === "history");
      const stamps = snapshots.map((entry) => entry.at);
      const memorySection = [...document.querySelectorAll(".res-section")].find((section) => section.querySelector(".res-chart"));
      return {
        snapshots: snapshots.length,
        histories: histories.length,
        historyUrls: histories.map((entry) => entry.url),
        // The gap between two samples: a range switch must not add a beat, and must not move the beat.
        cadence: stamps.slice(1).map((at, index) => at - stamps[index]),
        samples: memorySection?.querySelector(".res-section-note")?.textContent ?? null,
        foot: memorySection?.querySelector(".res-section-foot-window")?.textContent ?? null,
        label: document.querySelector(".res-range-select")?.textContent ?? null,
        lines: document.querySelectorAll(".res-chart-line").length,
      };
    };
    const first = summary();
    const six = await pick(/6 hour/i);
    const atSix = summary();
    document.querySelector(".res-button--stop").click();
    await wait(150);
    const stoppedFrom = window.__requests.length;
    const fifteen = await pick(/15 min/i);
    const stopped = summary();
    return {
      first,
      six: { ...six, ...atSix, snapshotsAfter: atSix.snapshots },
      snapshotsBefore: first.snapshots,
      stopped: { ...fifteen, ...stopped, asked: window.__requests.length - stoppedFrom },
    };
  });
  check("the range control offers six hours", range.six.option, range.six);
  check("choosing six hours reads the six-hour window",
    range.six.historyUrls.some((url) => url.includes("range=6h")), range.six.historyUrls.slice(-3));
  check("a range change asks the server for no new sample",
    range.six.snapshotsAfter === range.snapshotsBefore, { before: range.snapshotsBefore, after: range.six.snapshotsAfter });
  check("the polling stays on its own beat across a range switch",
    range.six.cadence.every((delta) => delta >= 14_000), range.six.cadence);
  check("the wider window is answered at the response's bound, one point a minute",
    /360 samples/.test(range.six.samples ?? "") && /~(1 min|5[0-9] s) apart/.test(range.six.samples ?? ""), range.six.samples);
  check("the chart's footnote names the window it actually holds",
    /History begins at/.test(range.first.foot ?? "") && /1 h/.test(range.first.foot ?? ""), range.first.foot);
  check("the six-hour chart keeps every series it drew at one hour", range.six.lines >= range.first.lines, {
    atSix: range.six.lines, atOneHour: range.first.lines,
  });
  check("while stopped, a range change asks the server for nothing", range.stopped.asked === 0, range.stopped);
  check("while stopped, the range switch still redraws the chart",
    /15 min/.test(range.stopped.label ?? "") && range.stopped.lines > 0, range.stopped);
  await rangePage.close();

  if (failures.length > 0) {
    console.log(JSON.stringify({ desktop, small, dark }, null, 2));
    throw new Error(`resource dashboard e2e failed:\n- ${failures.join("\n- ")}`);
  }
  console.log(
    `resource dashboard e2e: ${desktop.cards.length} cards, ${desktop.paths.length} series, ${desktop.figures.length} figures, `
      + `${desktop.missingMetrics.length} unavailable metrics, ${desktop.missingRows.length} uncollected rows, `
      + `${desktop.estimated} estimates, phone fits=${!small.bodyOverflowX}`,
  );
} finally {
  await browser.close();
  server.close();
}
