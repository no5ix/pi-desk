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
const GITLAB_PRODUCT_SUFFIX = /[ \t\r\n\f\v]*\**\((?:core|starter|premium|ultimate)(?:[ \t\r\n\f\v]+only)?\)\**/g;

/**
 * Reduce a heading's inline Markdown to the text a reader sees: image alt text,
 * link text, code span content; inline HTML and the emphasis marks disappear.
 */
export function inlineToPlainText(text: string): string {
  let out = text;
  // Inline HTML: comments and tags carry no text.
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/<\/?[A-Za-z][^>]*>/g, "");
  // Autolinks keep their destination; a plain `<tag>` was handled above.
  out = out.replace(/<((?:https?|mailto|ftp):[^>\s]*)>/g, "$1");
  // Images keep their alt; links keep their text. Reference forms
  // (`[text][ref]`, `[text]`, `[text][]`) keep the text too.
  out = out.replace(/!\[([^\]]*)\]\((?:[^()\s]|\([^()]*\)|\\[^])*\)/g, "$1");
  out = out.replace(/\[([^\]]*)\]\((?:[^()\s]|\([^()]*\)|\\[^])*\)/g, "$1");
  out = out.replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  out = out.replace(/\[([^\]]*)\]/g, "$1");
  // A code span contributes its content, marks excluded.
  out = out.replace(/(`+)([\s\S]*?)\1/g, "$2");
  // Emphasis marks. `_` only when it delimits: CommonMark keeps an intra-word
  // underscore, which is why `foo_foo_bar` keeps its own.
  out = out.replace(/(?<![\p{L}\p{N}])[*~]+(?=\S)/gu, "");
  out = out.replace(/(?<=\S)[*~]+(?![\p{L}\p{N}])/gu, "");
  out = out.replace(/(?<![\p{L}\p{N}])_+(?=\S)/gu, "");
  out = out.replace(/(?<=\S)_(?![\p{L}\p{N}])/gu, "");
  // Backslash escapes stand for the character itself.
  out = out.replace(/\\([\\`*_{}[\]()#+\-.!~|$'"<>%&^])/g, "$1");
  return out;
}

const utf8Encoder = new TextEncoder();

const methods: Record<SlugifyMode, (raw: string) => string> = {
  github: (raw) => inlineToPlainText(raw)
    .replace(NOT_A_WORD, "")
    .toLowerCase()
    .replace(/ /g, "-"),

  gitlab: (raw) => inlineToPlainText(raw)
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

  vscode: (raw) => encodeURI(
    inlineToPlainText(raw)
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

  "bitbucket-cloud": (raw) => `markdown-header-${methods.github(raw).replace(/-+/g, "-")}`,
};

/** The anchor for a heading's raw content, in the given mode. */
export function slugify(heading: string, mode: SlugifyMode = "github"): string {
  const method = methods[mode] ?? methods.github;
  return method(heading);
}

/**
 * Anchors must be unique: GitHub appends `-1`, `-2` … to a repeated heading, and
 * every other host this file knows does the same. `uniqueSlug` keeps that count
 * per document, so a document with two "Install" sections links to two anchors.
 */
export function createSlugUniqueFilter(mode: SlugifyMode) {
  const used = new Map<string, number>();
  return function uniqueSlug(heading: string): string {
    const base = slugify(heading, mode);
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
