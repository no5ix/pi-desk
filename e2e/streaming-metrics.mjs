import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { chromium } from "playwright";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { AssistantMessageHeader } = await jiti.import("../components/MessageView.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");

export async function checkStreamingMetrics(page) {
  const states = [
    {},
    { estimatedTokens: 1 },
    ...[9, 10, 99, 100, 111, 888, 999, 1000, 9999, 10000, 99999, 100000, 999999].map((estimatedTokens, i) => ({
      estimatedTokens,
      tps: [1.1, 9.9, 10, 99.9, 100, 111.1, 888.8, 999.9][i % 8],
    })),
    { estimatedTokens: 999999 },
    {},
  ];
  const markup = states.map(props => renderToStaticMarkup(React.createElement(
    I18nProvider, null,
    React.createElement(AssistantMessageHeader, { modelName: "Test Model", ...props }),
  )));
  // Render the production header in the loaded page's CSS, without a live model
  // or timing-dependent stream. Each replacement represents one stream update.
  const measurements = await page.evaluate((markup) => {
    const fixture = document.createElement("div");
    fixture.style.cssText = "position:fixed;top:0;left:0;width:calc(100% - 32px);visibility:hidden;font-size:14px;line-height:1.5";
    document.body.append(fixture);
    try {
      return ["sans-serif", "serif", "monospace"].map(font => {
        fixture.style.fontFamily = font;
        const samples = markup.map(html => {
          fixture.innerHTML = html + "<div>Output pane</div>";
          const header = fixture.firstElementChild;
          // The meter's span is the one that carries the estimate's title; the count and
          // the pill are its children. (The model-time span sits beside it when the row
          // has a time, so index-based walking would read the wrong child.)
          const meter = header.querySelector("span[title]");
          const tokens = meter?.firstElementChild;
          const rate = meter?.children[1];
          return {
            height: header.getBoundingClientRect().height,
            contentTop: header.nextElementSibling.getBoundingClientRect().top,
            tokenTop: tokens?.getBoundingClientRect().top,
            rateLeft: rate?.getBoundingClientRect().left,
            rateWidth: rate?.getBoundingClientRect().width,
            overflows: header.scrollWidth > fixture.clientWidth,
          };
        });
        return { font, samples };
      });
    } finally {
      fixture.remove();
    }
  }, markup);
  for (const { font, samples } of measurements) {
    const distinct = (rows, key) => [...new Set(rows.map(s => s[key]).filter(v => v !== undefined))];
    // The contract is the metered run: once the count column and the rate pill are
    // both on screen, growing the token count from nine to six digits and the rate
    // from one to three must move NOTHING — the header's height, the output pane's
    // top, the count's top, the pill's left and width. The two pre-pill shapes (bare
    // before the first token, count-only before the half-second rate sample) are
    // allowed their own, shorter rows; they are the meter arriving, not the meter
    // jittering. What is forbidden across them all is overflow, and any shape taller
    // than the full meter (a growth after the pill lands would shove the pane down).
    const withRate = samples.filter(s => s.rateWidth !== undefined);
    assert.ok(withRate.length >= 10, `${font}: the state list keeps its rate-pill cases`);
    assert.deepEqual({
      heights: distinct(withRate, "height").length,
      contentTops: distinct(withRate, "contentTop").length,
      tokenTops: distinct(withRate, "tokenTop").length,
      rateLefts: distinct(withRate, "rateLeft").length,
      rateWidths: distinct(withRate, "rateWidth").length,
    }, { heights: 1, contentTops: 1, tokenTops: 1, rateLefts: 1, rateWidths: 1 },
    `${font}: streaming header moves as the numbers grow: ${JSON.stringify({
      heights: distinct(withRate, "height"),
      contentTops: distinct(withRate, "contentTop"),
      tokenTops: distinct(withRate, "tokenTop"),
      rateLefts: distinct(withRate, "rateLeft"),
      rateWidths: distinct(withRate, "rateWidth"),
    })}`);
    assert.ok(!samples.some(s => s.overflows), `${font}: the header never overflows the column`);
    const tallest = Math.max(...withRate.map(s => s.height));
    assert.ok(samples.every(s => s.height <= tallest + 0.5),
      `${font}: no header shape grows taller than the full meter: ${JSON.stringify(samples.map(s => s.height))}`);
  }
  console.log("PASS: streaming metrics keep their height and numeric columns across updates");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 390, 320]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      await page.setContent('<body style="font-size:14px;line-height:1.5"></body>');
      await checkStreamingMetrics(page);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
