/**
 * Heading anchors, the way each host computes them.
 *
 * A table of contents is only worth reading when its links land on the heading,
 * so the anchor has to be the one the reader's viewer generates. The modes and
 * their transformations are the reference extension's
 * (`src/util/slugify.ts`, `Slugify_Methods`), ported to run without a Markdown
 * engine: `inlineToPlainText` here does the job of the reference's
 * `mdInlineToPlainText` (markdown-it's `parseInline`), for the heading shapes
 * that appear in real documents — emphasis, code spans, links, images, inline
 * HTML, escapes.
 *
 * The reference's `zola` mode is not here: it transliterates through a wasm
 * module, which this app does not ship.
 */

export const SLUGIFY_MODES = ["github", "gitlab", "gitea", "vscode", "azureDevops", "bitbucket-cloud"] as const;
export type SlugifyMode = (typeof SLUGIFY_MODES)[number];

/**
 * The punctuation class GitHub and GitLab remove: everything that is not a
 * letter, mark, number, connector punctuation (`_`), a dash, or a space.
 */
const NOT_A_WORD = /[^\p{L}\p{M}\p{Nd}\p{Nl}\p{Pc}\- ]/gu;

/**
 * Remove emphasis marks that delimit text: a run of `marks` goes when it opens
 * (not preceded by a letter/number, followed by a non-space) or closes
 * (preceded by a non-space, not followed by a letter/number) — the CommonMark
 * flanking rule `inlineToPlainText` approximates, applied to the whole run the
 * way markdown-it reads a delimiter run.
 *
 * A scanner, not a regex: the equivalent pattern needs lookbehind, and Safari
 * before 16.4 throws "Invalid regular expression: invalid group specifier
 * name" parsing one, which blanks every page that loads this module — the
 * #753 class. `lib/lookbehind-regex-compat.test.mjs` keeps the client bundle
 * free of them.
 */
const EMPHASIS_FLANK_LETTER = /^[\p{L}\p{N}]$/u;
const EMPHASIS_FLANK_SPACE = /^\s$/u;

function stripEmphasisRuns(text: string, marks: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (!marks.includes(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < text.length && marks.includes(text[j])) j += 1;
    const prev = i > 0 ? text[i - 1] : undefined;
    const next = j < text.length ? text[j] : undefined;
    const opens =
      (prev === undefined || !EMPHASIS_FLANK_LETTER.test(prev)) &&
      next !== undefined && !EMPHASIS_FLANK_SPACE.test(next);
    const closes =
      prev !== undefined && !EMPHASIS_FLANK_SPACE.test(prev) &&
      (next === undefined || !EMPHASIS_FLANK_LETTER.test(next));
    if (!opens && !closes) out += text.slice(i, j);
    i = j;
  }
  return out;
}
const GITLAB_PRODUCT_SUFFIX = /[ \t\r\n\f\v]*\**\((?:core|starter|premium|ultimate)(?:[ \t\r\n\f\v]+only)?\)\**/g;

/**
 * Reduce a heading's inline Markdown to the text a reader sees: image alt text,
 * link text, code span content; inline HTML and the emphasis marks disappear.
 */
/**
 * The labels a document defines as link references (`[label]: url`), lowercased
 * as CommonMark matches them.
 */
export function linkReferenceLabels(text: string): Set<string> {
  const labels = new Set<string>();
  for (const line of text.split("\n")) {
    const match = /^ {0,3}\[([^\]]+)\]:/.exec(line);
    if (match) labels.add(match[1].trim().toLowerCase().replace(/\s+/g, " "));
  }
  return labels;
}

export function inlineToPlainText(text: string, references?: ReadonlySet<string>): string {
  let out = text;
  // Inline HTML: comments and tags carry no text.
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/<\/?[A-Za-z][^>]*>/g, "");
  // Autolinks keep their destination; a plain `<tag>` was handled above.
  out = out.replace(/<((?:https?|mailto|ftp):[^>\s]*)>/g, "$1");
  // Images keep their alt; inline links keep their text. A reference link
  // (`[text][ref]`, `[text][]`, `[text]`) resolves ONLY when the document defines
  // that label: an undefined one is literal text to CommonMark, brackets and all,
  // and a slugifier that resolves it invents an anchor the page cannot link to.
  out = out.replace(/!\[([^\]]*)\]\((?:[^()\s]|\([^()]*\)|\\[^])*\)/g, "$1");
  out = out.replace(/\[([^\]]*)\]\((?:[^()\s]|\([^()]*\)|\\[^])*\)/g, "$1");
  const defined = (label: string, fallback: string): string => {
    if (!references) return fallback;
    return references.has(label.trim().toLowerCase().replace(/\s+/g, " ")) ? fallback : "";
  };
  out = out.replace(/\[([^\]]*)\]\[([^\]]*)\]/g, (all, text2, ref) => {
    const resolved = defined(ref.trim() === "" ? text2 : ref, text2);
    return resolved === "" ? all : resolved;
  });
  out = out.replace(/\[([^\]]*)\]/g, (all, text2) => {
    const resolved = defined(text2, text2);
    return resolved === "" ? all : resolved;
  });
  // A code span contributes its content, marks excluded.
  out = out.replace(/(`+)([\s\S]*?)\1/g, "$2");
  // Emphasis marks. `_` only when it delimits: CommonMark keeps an intra-word
  // underscore, which is why `foo_foo_bar` keeps its own.
  out = stripEmphasisRuns(out, "*~");
  out = stripEmphasisRuns(out, "_");
  // Backslash escapes stand for the character itself.
  out = out.replace(/\\([\\`*_{}[\]()#+\-.!~|$'"<>%&^])/g, "$1");
  return out;
}

const utf8Encoder = new TextEncoder();

const methods: Record<SlugifyMode, (raw: string, references?: ReadonlySet<string>) => string> = {
  github: (raw, references) => inlineToPlainText(raw, references)
    .replace(NOT_A_WORD, "")
    .toLowerCase()
    .replace(/ /g, "-"),

  gitlab: (raw, references) => inlineToPlainText(raw, references)
    .replace(/^[ \t\r\n\f\v]+/, "")
    .replace(/[ \t\r\n\f\v]+$/, "")
    .toLowerCase()
    .replace(GITLAB_PRODUCT_SUFFIX, "")
    .replace(NOT_A_WORD, "")
    .replace(/ /g, "-")
    .replace(/-+/g, "-")
    // A digits-only anchor would read as an issue reference.
    .replace(/^(\d+)$/, "anchor-$1"),

  gitea: (raw) => raw
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .toLowerCase(),

  vscode: (raw, references) => encodeURI(
    inlineToPlainText(raw, references)
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/[\]\[\!'"#$%&()*+,.\/:;<=>?@\\^_{|}~`。，、；：？！…—·ˉ¨‘’“”々～‖∶＂＇｀｜〃〔〕〈〉《》「」『』．〖〗【】（）［］｛｝]/g, "")
      .replace(/^-+/, "")
      .replace(/-+$/, ""),
  ),

  azureDevops: (raw) => {
    const slug = raw.trim().toLowerCase().replace(/\p{Zs}/gu, "-");
    if (/^\d/.test(slug)) {
      // A leading digit makes Azure DevOps read the anchor as a section number,
      // so the whole slug goes through percent-encoding.
      return Array.from(utf8Encoder.encode(slug), (byte) => `%${byte.toString(16).toUpperCase()}`).join("");
    }
    return encodeURIComponent(slug);
  },

  "bitbucket-cloud": (raw, references) => `markdown-header-${methods.github(raw, references).replace(/-+/g, "-")}`,
};

/** The anchor for a heading's raw content, in the given mode. */
export function slugify(heading: string, mode: SlugifyMode = "github", references?: ReadonlySet<string>): string {
  const method = methods[mode] ?? methods.github;
  return method(heading, references);
}

/**
 * Anchors must be unique: GitHub appends `-1`, `-2` … to a repeated heading, and
 * every other host this file knows does the same. `uniqueSlug` keeps that count
 * per document, so a document with two "Install" sections links to two anchors.
 */
export function createSlugUniqueFilter(mode: SlugifyMode) {
  const used = new Map<string, number>();
  return function uniqueSlug(heading: string, references?: ReadonlySet<string>): string {
    const base = slugify(heading, mode, references);
    const seen = used.get(base);
    if (seen === undefined) {
      used.set(base, 0);
      return base;
    }
    const next = seen + 1;
    used.set(base, next);
    return `${base}-${next}`;
  };
}
