#!/usr/bin/env node
/**
 * Controlled Markdown Preview benchmark.
 * Separates normalization/frontmatter, the Markdown parser, the remaining
 * ReactMarkdown pipeline/React serialization, and browser readiness/layout reads.
 * It also rejects large-preview CSS that materially changes the document scroll height.
 *
 * Usage:
 *   node --experimental-strip-types scripts/markdown-preview-bench.mjs
 *   node --experimental-strip-types scripts/markdown-preview-bench.mjs --blocks=250,1000,2500
 *   node --experimental-strip-types scripts/markdown-preview-bench.mjs --files=docs/large-a.md,docs/large-b.md
 *   node --experimental-strip-types scripts/markdown-preview-bench.mjs --json=test-results/markdown-preview-bench.json
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { chromium } from "playwright";
import { createJiti } from "jiti";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const value = argv.find((arg) => arg.startsWith("--" + name + "="));
  return value ? value.slice(name.length + 3) : fallback;
};
const blockCounts = flag("blocks", "250,1000,2500")
  .split(",").map((value) => Number(value.trim()))
  .filter((value) => Number.isSafeInteger(value) && value > 0);
const inputFiles = flag("files", "").split(",").map((value) => value.trim()).filter(Boolean);
if (!inputFiles.length && !blockCounts.length) throw new Error("--blocks must contain positive integers");

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const [{ default: ReactMarkdown }, markdown, frontmatterModule] = await Promise.all([
  jiti.import("react-markdown"),
  jiti.import("../lib/markdown.ts"),
  jiti.import("../lib/frontmatter.ts"),
]);
const { markdownPreviewRemarkPlugins, markdownPreviewRehypePlugins, normalizeDisplayMath } = markdown;
const { parseFrontmatter } = frontmatterModule;

function fixture(blocks) {
  const sections = [];
  for (let i = 0; i < blocks; i += 1) {
    sections.push("## Section " + (i + 1) + ": Architecture and behavior\n\n"
      + "A representative paragraph with **bold text**, *emphasis*, an inline `code symbol`, "
      + "a [reference link][guide], and a CJK sentence: 这是用于检查中文标点与链接边界的内容.\n\n"
      + "- First item with a nested detail\n- Second item with a number " + (i + 1) + "\n  - Nested item with ~~strikethrough~~\n\n"
      + "| Property | Value | Notes |\n| --- | ---: | --- |\n| Index | " + (i + 1) + " | Stable fixture row |\n| Status | Ready | GFM table layout |\n\n"
      + "> [!NOTE]\n> This is a GitHub-style alert with a short explanation.\n\n"
      + "```typescript\nexport function section" + (i + 1) + "() {\n  return { index: " + (i + 1) + ", enabled: true };\n}\n```\n\n"
      + "Inline math $x + y = z$ and display math:\n\n$$\nf(x) = x^2 + " + (i + 1) + "\n$$\n\n"
      + "A footnote reference[^note].");
  }
  return "---\ntitle: Markdown Preview benchmark\ntags: [performance, regression]\n---\n\n"
    + "[guide]: https://example.com/docs \"Reference link\"\n"
    + "[^note]: Shared footnote definition used by all repeated sections.\n\n"
    + sections.join("\n\n") + "\n";
}

function timerPlugin(onParsed) {
  return function remarkParseTimer() {
    return function recordParsedTree() {
      onParsed(performance.now());
    };
  };
}

function BenchmarkCode({ className, children }) {
  const raw = String(children ?? "");
  const isBlock = Boolean(className?.includes("language-")) || raw.includes("\n");
  if (!isBlock) return React.createElement("code", { className }, children);
  const language = className?.replace("language-", "") ?? "text";
  return React.createElement("div", { className: "markdown-code-block" },
    React.createElement("div", { className: "markdown-code-header" },
      React.createElement("span", { className: "markdown-code-lang" }, language)),
    React.createElement("div", { className: "markdown-code-body" },
      React.createElement("pre", null, React.createElement("code", { className }, children))),
  );
}

function BenchmarkPre({ children }) {
  return children;
}

const benchmarkMarkdownComponents = { code: BenchmarkCode, pre: BenchmarkPre };

async function measureBrowserLayout(browser, source, themeCss, clientBundle) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
  try {
    const shellStart = performance.now();
    await page.setContent("<!doctype html><html><head><style>"
      + "html,body{margin:0;height:100%;font:14px/1.55 system-ui,sans-serif}.preview-scroll{height:820px;overflow:auto}"
      + ".markdown-body{padding:24px 32px}pre{overflow:auto}table{border-collapse:collapse;width:100%}"
      + "td,th{padding:4px 8px;border:1px solid #ccc}" + themeCss
      + "</style></head><body><div class=\"preview-scroll\"><div id=\"markdown-root\"></div></div></body></html>", { waitUntil: "load" });
    const browserShellReadyMs = performance.now() - shellStart;
    const bundleStart = performance.now();
    await page.addScriptTag({ content: clientBundle });
    const browserBundleInitMs = performance.now() - bundleStart;
    const clientRenderReadyMs = await page.evaluate(async (markdownSource) => {
      const start = performance.now();
      window.renderMarkdownPreview(markdownSource);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return performance.now() - start;
    }, source);
    return await page.evaluate(async ({ browserShellReadyMs, browserBundleInitMs, clientRenderReadyMs }) => {
      const scroller = document.querySelector(".preview-scroll");
      const root = document.querySelector(".markdown-file-preview");
      const samples = [];
      for (const fraction of [0, 0.5, 1]) {
        scroller.scrollTop = Math.max(0, (scroller.scrollHeight - scroller.clientHeight) * fraction);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const start = performance.now();
        let visibleBlockChecksum = 0;
        const viewport = scroller.getBoundingClientRect();
        for (const block of root.children) {
          const rect = block.getBoundingClientRect();
          if (rect.bottom >= viewport.top - 100 && rect.top <= viewport.bottom + 100) {
            visibleBlockChecksum += rect.width + rect.height;
          }
        }
        const scrollHeight = root.scrollHeight;
        samples.push({
          fraction,
          layoutMs: Number((performance.now() - start).toFixed(2)),
          scrollHeight,
          visibleBlockChecksum: Math.round(visibleBlockChecksum),
        });
      }
      const heights = samples.map((sample) => sample.scrollHeight);
      const scrollHeightDeltaRatio = (Math.max(...heights) - Math.min(...heights))
        / Math.max(1, Math.max(...heights));
      if (scrollHeightDeltaRatio > 0.02) {
        throw new Error(`Document height changed by ${(scrollHeightDeltaRatio * 100).toFixed(1)}% while scrolling`);
      }
      const layoutTimes = samples.map((sample) => sample.layoutMs).sort((a, b) => a - b);
      return {
        browserShellReadyMs: Number(browserShellReadyMs.toFixed(2)),
        browserBundleInitMs: Number(browserBundleInitMs.toFixed(2)),
        clientRenderReadyMs: Number(clientRenderReadyMs.toFixed(2)),
        samples,
        maxLayoutMs: Math.max(...samples.map((sample) => sample.layoutMs)),
        medianLayoutMs: layoutTimes[1],
        scrollHeight: root.scrollHeight,
        scrollHeightDeltaRatio: Number(scrollHeightDeltaRatio.toFixed(4)),
        domElements: document.querySelectorAll("*").length,
      };
    }, { browserShellReadyMs, browserBundleInitMs, clientRenderReadyMs });
  } finally {
    await page.close();
  }
}

const themeCss = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const browserBundleResult = await build({
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  target: "es2020",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: { "@": resolve(process.cwd()) },
  stdin: {
    sourcefile: "markdown-preview-bench.client.jsx",
    resolveDir: process.cwd(),
    loader: "jsx",
    contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import ReactMarkdown from "react-markdown";
      import { markdownPreviewRemarkPlugins, markdownPreviewRehypePlugins } from "./lib/markdown.ts";
      const root = createRoot(document.getElementById("markdown-root"));
      const components = {
        code: ${BenchmarkCode.toString()},
        pre: ${BenchmarkPre.toString()},
      };
      window.renderMarkdownPreview = (source) => flushSync(() => root.render(
        React.createElement("div", { className: "markdown-body markdown-file-preview" },
          React.createElement(ReactMarkdown, {
            remarkPlugins: markdownPreviewRemarkPlugins,
            rehypePlugins: markdownPreviewRehypePlugins,
            components,
          }, source),
        ),
      ));
    `,
  },
  logLevel: "silent",
});
const browserBundle = browserBundleResult.outputFiles[0].text;
const inputs = inputFiles.length
  ? await Promise.all(inputFiles.map(async (filePath) => ({ label: basename(filePath), source: await readFile(resolve(filePath), "utf8") })))
  : blockCounts.map((blocks) => ({ label: "synthetic-" + blocks + "-blocks", blocks, source: fixture(blocks) }));
const browser = await chromium.launch({ headless: true });
const results = [];
try {
  for (const input of inputs) {
    const { source } = input;
    const normalizeStart = performance.now();
    const normalized = normalizeDisplayMath(source);
    const parsedFrontmatter = parseFrontmatter(normalized);
    const normalizeMs = performance.now() - normalizeStart;

    let parseCompletedAt = null;
    const renderStart = performance.now();
    const html = renderToStaticMarkup(
      React.createElement("div", { className: "markdown-body markdown-file-preview" },
        parsedFrontmatter.data ? React.createElement("pre", null, JSON.stringify(parsedFrontmatter.data)) : null,
        React.createElement(ReactMarkdown, {
          remarkPlugins: [timerPlugin((time) => { parseCompletedAt ??= time; }), ...markdownPreviewRemarkPlugins],
          rehypePlugins: markdownPreviewRehypePlugins,
          components: benchmarkMarkdownComponents,
        }, normalized),
      ),
    );
    const renderEnd = performance.now();
    const parseMs = parseCompletedAt === null ? null : parseCompletedAt - renderStart;
    const pipelineMs = parseCompletedAt === null ? null : renderEnd - parseCompletedAt;
    const browserLayout = await measureBrowserLayout(browser, source, themeCss, browserBundle);
    const result = {
      file: input.label,
      blocks: input.blocks ?? null,
      sourceBytes: Buffer.byteLength(source),
      normalizeAndFrontmatterMs: Number(normalizeMs.toFixed(2)),
      markdownParseMs: parseMs === null ? null : Number(parseMs.toFixed(2)),
      remarkRehypeReactAndSerializeMs: pipelineMs === null ? null : Number(pipelineMs.toFixed(2)),
      serverRenderTotalMs: Number((renderEnd - renderStart).toFixed(2)),
      htmlBytes: Buffer.byteLength(html),
      ...browserLayout,
    };
    results.push(result);
    console.log(JSON.stringify(result));
  }
} finally {
  await browser.close();
}

const output = flag("json", "");
if (output) {
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version, results }, null, 2) + "\n");
  console.log("Wrote " + output);
}
