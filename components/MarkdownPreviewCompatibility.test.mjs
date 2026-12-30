import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const [{ default: ReactMarkdown }, markdown, frontmatterModule] = await Promise.all([
  jiti.import("react-markdown"),
  jiti.import("../lib/markdown.ts"),
  jiti.import("../lib/frontmatter.ts"),
]);
const { markdownPreviewRemarkPlugins, markdownPreviewRehypePlugins } = markdown;
const { parseFrontmatter } = frontmatterModule;

function render(source) {
  return renderToStaticMarkup(
    React.createElement(ReactMarkdown, {
      remarkPlugins: markdownPreviewRemarkPlugins,
      rehypePlugins: markdownPreviewRehypePlugins,
    }, source),
  );
}

test("Markdown Preview retains GFM tables, task lists, and strikethrough", () => {
  const html = render([
    "| Name | State |",
    "| --- | --- |",
    "| Preview | Ready |",
    "",
    "- [x] Completed",
    "- [ ] Pending",
    "",
    "~~removed~~",
  ].join("\n"));

  assert.match(html, /<table>/);
  assert.match(html, /<input[^>]*checked/);
  assert.match(html, /<del>removed<\/del>/);
});

test("Markdown Preview retains reference links, footnotes, and CJK autolink boundaries", () => {
  const html = render([
    "[guide]: https://example.com/docs",
    "",
    "[Read the guide][guide] and visit https://example.com，中文说明.",
    "",
    "A note[^note].",
    "",
    "[^note]: Footnote content.",
  ].join("\n"));

  assert.match(html, /href="https:\/\/example\.com\/docs"/);
  assert.match(html, /href="https:\/\/example\.com"/);
  assert.match(html, /，中文说明/);
  assert.match(html, /data-footnote-ref/);
  assert.match(html, /data-footnote-backref/);
  assert.match(html, /Footnote content/);
});

test("Markdown Preview retains inline and display math rendering", () => {
  const html = render("Inline $x^2$\n\n$$\ny = mx + b\n$$");
  assert.match(html, /class="katex"/);
  assert.match(html, /katex-display/);
});

test("Markdown Preview retains code fences and sanitizes unsafe raw HTML", () => {
  const html = render([
    "```typescript",
    "const answer: number = 42;",
    "```",
    "",
    '<span class="safe-label">Safe HTML</span>',
    '<script>window.__markdownPreviewInjected = true</script>',
    '<iframe src="https://example.com"></iframe>',
  ].join("\n"));

  assert.match(html, /language-typescript/);
  assert.match(html, /const answer: number = 42/);
  assert.match(html, /Safe HTML/);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /<iframe\b/i);
});

test("Markdown Preview extracts YAML frontmatter without displaying it as document text", () => {
  const source = "---\ntitle: Example document\ntags: [one, two]\n---\n\n# Body";
  const frontmatter = parseFrontmatter(source);
  assert.equal(frontmatter.data?.title, "Example document");
  assert.match(frontmatter.rest, /^\s*# Body/);
  const html = render(frontmatter.rest);
  assert.match(html, /<h1>Body<\/h1>/);
  assert.doesNotMatch(html, /Example document/);
});
