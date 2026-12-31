import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, webkit } from "playwright";

/**
 * The session row's "…" menu, opened by a tap on a phone, measured frame by frame.
 *
 * The reader's report: tapping "…" makes the menu "flash once". It was real. The row's menu
 * is placed by hooks/useMenuPlacement.ts, whose FIRST pass places the panel for the height it
 * is expected to settle at (the cap floor) and whose measured-height pass lands on the next
 * frame. A row near the bottom of a phone screen is the worst case: the floor places the panel
 * ~270px above its final box, and WebKit paints that frame already at 0.36+ opacity (Chromium
 * hides it behind the pop-in's opacity 0, which is why this never showed on Linux) — the panel
 * pops in at the wrong spot, then snaps down. The fix is the rule the composer's branch panel
 * already follows: a menu that wants one visible rectangle is held invisible until a placement
 * reports the measured box (`settled`).
 *
 * So this opens the real row's menu (the real components/SessionSidebar.tsx, mounted through
 * the sidebar-menu-placement fixture's exporter) and asserts, per painted frame:
 *  - every VISIBLE frame sits at the menu's final top (no jump — the flash),
 *  - the menu never unmounts after it first appears (no close-then-reopen blink).
 */
const out = "test-results/sidebar-menu-open-flash";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/sidebar-menu-placement.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{
    name: "actual-sidebar-row",
    setup(bundler) {
      bundler.onLoad({ filter: /components[/\\]SessionSidebar\.tsx$/ }, async ({ path }) => ({
        loader: "tsx",
        contents: `${await readFile(path, "utf8")}\nexport { SessionItem as SidebarSessionFixture };`,
      }));
    },
  }],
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

const browsers = [];
try {
  for (const [name, browserType] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await browserType.launch();
    browsers.push(browser);
    const page = await browser.newPage({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(base);
    await page.evaluate(() => {
      window.__frames = [];
      const t0 = performance.now();
      const record = () => {
        const menu = document.querySelector(".session-item-menu");
        if (menu) {
          const cs = getComputedStyle(menu);
          window.__frames.push({ t: Math.round(performance.now() - t0), top: Math.round(menu.getBoundingClientRect().top), vis: cs.visibility });
        } else {
          window.__frames.push({ t: Math.round(performance.now() - t0), missing: true });
        }
        if (window.__frames.length < 120) requestAnimationFrame(record);
      };
      requestAnimationFrame(record);
    });
    await page.locator(".session-item-more").first().tap();
    await page.waitForTimeout(800);
    const frames = await page.evaluate(() => window.__frames);

    const appeared = frames.findIndex((f) => !f.missing);
    assert.ok(appeared >= 0, `${name}: the menu mounted on the tap`);
    const reopened = frames.slice(appeared + 1).some((f) => f.missing);
    assert.ok(!reopened, `${name}: the menu never unmounts while it is open (a close-then-reopen blink)`);

    const visible = frames.filter((f) => !f.missing && f.vis === "visible");
    assert.ok(visible.length > 0, `${name}: the menu becomes visible`);
    const finalTop = visible[visible.length - 1].top;
    for (const frame of visible) {
      assert.ok(Math.abs(frame.top - finalTop) <= 4,
        `${name}: every visible frame is the final rectangle — the menu "flashing once" was a panel painted at the provisional cap-floor placement and moved 270px one frame later (${JSON.stringify(visible.slice(0, 4))})`);
    }
    assert.deepEqual(errors, [], `${name}: no page errors`);
    await page.close();
    console.log(`sidebar row menu opens once, at its final box, in ${name} (${visible.length} visible frames, top ${finalTop})`);
  }
} finally {
  for (const browser of browsers) await browser.close();
  server.close();
}
