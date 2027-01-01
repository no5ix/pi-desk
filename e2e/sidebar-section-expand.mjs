import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The Projects section expands in ONE phase (the report: "it expands some of them
 * first and then expands the remaining ones, so it's not smooth").
 *
 * The section box animates a height measured on the click frame. The failure mode
 * is content that lands after the measurement — here a project whose own fold was
 * clicked 60ms before the section folded, so its children box is still animating
 * when the section opens (the user's flow: unfold a few projects, then fold and
 * unfold the section). The measured end is then smaller than the final content:
 * the box clips the late rows and the release to `auto` shows them in one jump —
 * the second phase. The growth follower retargets the running transition to the
 * height the content has now, so every frame moves a little and the release snaps
 * nothing.
 *
 * This bundles the real module and the real CSS over the sidebar's DOM contract
 * (e2e/sidebar-section-expand.fixture.jsx) and samples every animation frame.
 */
const out = "test-results/sidebar-section-expand";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/sidebar-section-expand.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: { "@": process.cwd() },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
const server = createServer((req, res) => {
  if (req.url === "/fixture.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(js);
    return;
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}
    html,body,#root{margin:0;width:100%;height:100%}button{font:inherit}
    </style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 420, height: 400 } });
page.on("pageerror", (error) => { throw error; });
await page.goto(base);
await page.waitForSelector('[data-testid="expand-all"]');

const _rowMain = (root) => `.sidebar-project-tree-row-main[data-project="${root}"]`;

// The two-phase shape, deterministically: "Expand all projects" arms every
// project's own opening transition while the section is folded, and the section
// expands 50ms later. Every children box mounts at zero and opens inside the
// section, whose measured end height is the rows only. Without the growth
// follower the section is a 120px window for 240ms and its release shows every
// session in one jump — "some expand first, then the rest".
await page.click('[data-testid="expand-all"]');
await page.waitForTimeout(50);

// Expand the section and sample every frame: the box's height, its content height,
// and each group's children-box height.
const series = await page.evaluate(async () => {
  const trigger = document.querySelector(".sidebar-project-tree-header .sidebar-chats-title");
  const samples = [];
  const t0 = performance.now();
  trigger.click();
  await new Promise((resolve) => {
    const tick = () => {
      const body = document.querySelector(".sidebar-projects-section-body");
      const groups = body ? [...body.querySelectorAll(".sidebar-project-tree-group")] : [];
      const boxes = groups.map((g) => {
        const c = g.querySelector(".sidebar-project-tree-children");
        return c ? Math.round(c.getBoundingClientRect().height) : 0;
      });
      samples.push({
        t: Math.round(performance.now() - t0),
        h: body ? Math.round(body.getBoundingClientRect().height) : -1,
        sh: body ? body.scrollHeight : -1,
        boxes,
      });
      if (performance.now() - t0 > 700) return resolve();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  return samples;
});

assert.ok(series.length > 20, `frame sampling ran (${series.length} frames)`);

// The first frames land before React has committed the opened section: take the
// first sample that already carries the four groups.
const first = series.find((s) => s.h >= 0 && s.boxes.length >= 4);
assert.ok(first, "the section mounted with its four groups");

const start = first;
assert.ok(start.h >= 0 && start.h < 200,
  `the section starts closed and its boxes start at zero (${start.h}px, boxes ${start.boxes.join(",")})`);
const finalH = series[series.length - 1].h;
const finalContent = series[series.length - 1].sh;
assert.ok(finalH > 500, `the section opens to its full content (${finalH}px)`);
assert.ok(Math.abs(finalH - finalContent) <= 2,
  `the box ends at its content height (${finalH} vs ${finalContent}): nothing is clipped at the end`);

// No frame carries a third of the distance: the movement is continuous.
let maxDelta = 0;
for (let i = 1; i < series.length; i += 1) {
  maxDelta = Math.max(maxDelta, series[i].h - series[i - 1].h);
}
assert.ok(maxDelta < (finalH - start.h) / 3,
  `the section grows continuously: the largest frame step is ${maxDelta}px of ${finalH - start.h}px`);

// Every project's children box opens fully by the end — and each box's growth
// rides the curve, not one jump at the release.
const finalBoxes = series[series.length - 1].boxes;
assert.equal(finalBoxes.length, 4, "every group is present at the end");
for (let box = 0; box < 4; box += 1) {
  const end = finalBoxes[box];
  assert.ok(end > 150, `project ${box}'s sessions are mounted at the end (${end}px)`);
  let boxMax = 0;
  for (let i = 1; i < series.length; i += 1) {
    if (!series[i].boxes || series[i].boxes.length < 4) continue;
    boxMax = Math.max(boxMax, series[i].boxes[box] - (series[i - 1].boxes[box] ?? 0));
  }
  assert.ok(boxMax < end * 0.6, `project ${box}'s box grows continuously: largest frame step ${boxMax}px of ${end}px`);
}

// The end is a plateau: after the movement stops, the height does not jump.
const tail = series.slice(-10).map((s) => s.h);
const plateau = Math.max(...tail) - Math.min(...tail);
assert.ok(plateau <= 2, `the release is not a second phase (last 10 frames move ${plateau}px)`);

await browser.close();
server.close();
console.log("sidebar-section-expand: ok");
