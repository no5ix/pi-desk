#!/usr/bin/env node
/**
 * Generates `lib/editor/ayu-monokai.ts` from the vendored TextMate theme, so
 * the editor, the completion menu and the read view all read one palette.
 *
 *   node scripts/build-ayu-monokai.mjs
 *
 * Source: `vendor/ayu-monokai/Ayu Monokai-color-theme.json` (the theme file
 * from the Ayu Monokai VS Code extension). Nothing here is hand-copied: the UI
 * colours come from `workbench.colorCustomizations`, the syntax colours from
 * `tokenColors`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
// The tokenizers the Edit panel registers of its own. Node reads the TypeScript
// module directly (type stripping), so this file paints exactly the scopes those
// grammars emit: a grammar that starts painting a scope the palette has no role
// for stops the build instead of quietly drawing the editor's default ink.
import { APP_GRAMMARS } from "../lib/editor/app-grammars.ts";

const ROOT = process.cwd();
const THEME_FILE = path.join(ROOT, "vendor/ayu-monokai/Ayu Monokai-color-theme.json");

function stripJsonComments(text) {
  return text
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/,(\s*[}\]])/g, "$1");
}

const theme = JSON.parse(stripJsonComments(readFileSync(THEME_FILE, "utf8")));
const colors = theme.colors ?? {};
const tokenColors = theme.tokenColors ?? [];

/** TextMate scope prefixes → the scope names Monaco's languages emit. Monaco
 *  matches a rule against a token's scope by prefix, so a coarse prefix set is
 *  enough, and the TextMate names that survive are the ones a real token gets. */
const MONACO_SCOPES = [
  ["comment", "comment"],
  ["string", "string"],
  ["constant.numeric", "number"],
  ["constant.language", "constant.language"],
  ["constant", "constant"],
  ["keyword.operator", "keyword.operator"],
  ["keyword", "keyword"],
  ["storage.type", "storage.type"],
  ["storage", "storage"],
  ["support.type.property-name", "type"],
  ["support.type", "type"],
  ["support.class", "class"],
  ["support.function", "identifier"],
  ["support", "support"],
  ["entity.name.tag", "tag"],
  ["entity.name.function", "identifier"],
  ["entity.name.type", "type.identifier"],
  ["entity.name", "entity.name"],
  ["entity.other.attribute-name", "attribute.name"],
  ["variable.language", "variable.language"],
  ["variable.parameter", "parameter"],
  ["variable.member", "property"],
  ["variable", "variable"],
  ["meta.tag", "metatag"],
  ["punctuation.definition.tag", "metatag"],
  ["punctuation.separator", "delimiter"],
  ["punctuation", "delimiter"],
  ["invalid", "invalid"],
  ["meta.decorator", "annotation"],
  ["meta.diff.header", "metatag"],
  // Markdown's own markup. Monaco's Markdown tokenizer emits `keyword` for a
  // heading, a list bullet and a rule, `strong`/`emphasis` for the pairs, `variable`
  // for inline code, `string.link` for a link and `quote` for a quotation, so the
  // document's markup has to be named here: without it a Markdown file is coloured
  // as prose with no structure, and the editor and the preview of one file disagree.
  ["markup.heading", "keyword"],
  ["markup.bold", "strong"],
  ["markup.italic", "emphasis"],
  ["markup.quote", "quote"],
  ["markup.list", "keyword"],
  ["markup.underline.link", "string.link"],
  ["string.other.link", "string.link"],
  ["markup.raw.inline", "variable"],
  ["markup.table", "delimiter"],
  ["meta.separator", "keyword"],
  ["markup.inserted", "string.inserted"],
  ["markup.deleted", "string.deleted"],
  ["markup.changed", "string.changed"],
];

/** The most specific rule wins; Monaco applies `inherit` rules in order, so the
 *  generated list is ordered from the most to the least specific prefix. */
const syntaxRules = new Map();
for (const entry of tokenColors) {
  const scopes = Array.isArray(entry.scope) ? entry.scope : String(entry.scope ?? "").split(",");
  const foreground = entry.settings?.foreground;
  const fontStyle = entry.settings?.fontStyle;
  for (const raw of scopes) {
    const scope = raw.trim();
    if (!scope) continue;
    for (const [prefix, monaco] of MONACO_SCOPES) {
      if (scope === prefix || scope.endsWith(` ${prefix}`) || scope === monaco) {
        const existing = syntaxRules.get(monaco);
        // Later entries in the theme refine earlier ones; a rule with no
        // foreground is a reset and must not erase a colour already set.
        if (foreground) syntaxRules.set(monaco, { token: monaco, foreground, fontStyle });
        else if (existing && fontStyle) existing.fontStyle = fontStyle;
      }
    }
  }
}

/** The palette in CSS custom properties, so plain CSS (the file panel chrome,
 *  the read view, the fallback editor) reads the same values. */
const CSS_VARS = {
  "editor-background": colors["editor.background"],
  "editor-foreground": colors["editor.foreground"],
  "editor-selection-background": colors["editor.selectionBackground"],
  "editor-selection-highlight": colors["editor.selectionHighlightBackground"],
  "editor-word-highlight": colors["editor.wordHighlightBackground"],
  "editor-cursor": colors["editorCursor.foreground"],
  "editor-line-highlight": colors["editor.lineHighlightBackground"],
  "editor-line-number": colors["editorLineNumber.foreground"],
  "editor-line-number-active": colors["editorLineNumber.activeForeground"],
  "editor-gutter-background": colors["editorGutter.background"],
  "editor-gutter-added": colors["editorGutter.addedBackground"],
  "editor-gutter-modified": colors["editorGutter.modifiedBackground"],
  "editor-gutter-deleted": colors["editorGutter.deletedBackground"],
  "editor-guide": colors["editorIndentGuide.background1"],
  "editor-guide-active": colors["editorIndentGuide.activeBackground1"],
  "editor-find-match": colors["editor.findMatchBackground"],
  "editor-find-match-border": colors["editor.findMatchBorder"],
  "editor-bracket-match": colors["editorBracketMatch.background"],
  "editor-bracket-match-border": colors["editorBracketMatch.border"],
  "editor-widget-background": colors["editorWidget.background"],
  "editor-widget-border": colors["editorWidget.border"],
  "editor-suggest-highlight": colors["editorSuggestWidget.highlightForeground"],
  "editor-suggest-selected": colors["editorSuggestWidget.selectedBackground"],
  "editor-hover-background": colors["editorHoverWidget.background"],
  "editor-hover-border": colors["editorHoverWidget.border"],
  "editor-scrollbar-slider": colors["editorScrollbarSlider.background"],
  "editor-scrollbar-slider-hover": colors["editorScrollbarSlider.hoverBackground"],
  "list-hover": colors["list.hoverBackground"],
  "list-active-selection": colors["list.activeSelectionBackground"],
  "list-inactive-selection": colors["list.inactiveSelectionBackground"],
  "list-highlight": colors["list.highlightForeground"],
  "menu-background": colors["menu.background"],
  "menu-selection": colors["menu.selectionBackground"],
  "menu-foreground": colors["menu.foreground"],
  "menu-selection-foreground": colors["menu.selectionForeground"],
  "menu-separator": colors["menu.separatorBackground"],
  "panel-background": colors["panel.background"],
  "panel-border": colors["panel.border"],
  "side-bar-background": colors["sideBar.background"],
  "activity-bar-background": colors["activityBar.background"],
  "status-bar-background": colors["statusBar.background"],
  "title-bar-background": colors["titleBar.activeBackground"],
  "tab-active-background": colors["tab.activeBackground"],
  "tab-inactive-background": colors["tab.inactiveBackground"],
  "text-link-foreground": colors["textLink.foreground"],
  "diff-inserted": colors["diffEditor.insertedTextBackground"],
  "diff-deleted": colors["diffEditor.removedTextBackground"],
};

/** The palette's roles, spelled the way the app spells them: the request's
 *  table, and the `--code-*` tokens in app/native-theme.css that paint Prism,
 *  the Markdown preview and the fenced block. The vendored theme's own
 *  `tokenColors` are finer (control keywords, properties, tags), and those stay
 *  authoritative; these six are the roles the task names, and where the theme
 *  and the table differ for a role the table wins, so the editor, the preview
 *  and a Markdown file's source read one palette. Every value here is a colour
 *  the theme itself uses. */
/** The palette's roles, spelled the way Monaco spells its tokens.
 *
 *  The keys are the scope names the generator emits (the right column of
 *  `MONACO_SCOPES`), because Monaco matches a rule against those. The vendored
 *  theme is finer-grained and stays authoritative for everything not listed;
 *  where a role in the app's table and the theme's own hue differ, the table
 *  wins, so the editor, the Markdown preview and the Prism read view show one
 *  palette for one document.
 *
 *  Two shared scopes are a deliberate compromise, and both are the palette's
 *  choice rather than the theme's:
 *   - `identifier` is Monaco's name for a function or class *declaration* name
 *     (and, in a few grammars, for a plain identifier). It carries the function
 *     amber — the theme paints it yellow, the palette names amber for functions.
 *   - `keyword` is what Monaco's Markdown tokenizer emits for a heading, a list
 *     bullet and a rule, the same scope a programming keyword uses. A heading in
 *     the editor is therefore the keyword orange, while the preview shows the
 *     heading amber; the token model gives no Markdown-only scope to separate
 *     them. Everything the Markdown table can name in Monaco — bold, italic, a
 *     quotation, a link — is listed below and matches the preview.
 */
const ROLE_OVERRIDES = {
  comment: "#646F73",             // --code-comment
  keyword: "#FF8F40",               // --code-keyword
  "keyword.operator": "#B3AE9C",    // --code-operator
  storage: "#FF8F40",
  "storage.type": "#FF8F40",        // the `function` / `class` / `const` word
  string: "#AAD94C",                // --code-string
  number: "#D2A6FF",                // --code-constant
  constant: "#D2A6FF",
  "constant.language": "#D2A6FF",
  identifier: "#FFB454",            // --code-function
  type: "#59C2FF",                  // --code-type
  "type.identifier": "#59C2FF",
  class: "#59C2FF",
  property: "#F07178",              // --code-property: a member, a JSON key
  variable: "#BFBDB6",              // --editor-fg
  parameter: "#BFBDB6",
  "variable.language": "#FF8F40",   // `this`, `self`
  tag: "#F07178",                   // markup tags: the property rose
  "attribute.name": "#FFB454",      // --code-function
  metatag: "#FFB454",
  annotation: "#FFB454",
  delimiter: "#BFBDB6",
  invalid: "#F04747",
  // Markdown markup, the preview's table (the markup scopes above route here).
  strong: "#FF8F40",                // --md-strong: the keyword
  emphasis: "#BFBDB6",              // the default ink, in italic
  quote: "#646F73",               // --md-quote: the comment tone
  "string.link": "#59C2FF",         // --md-link: the type colour
  "string.inserted": "#98E6C2",     // --code-inserted
  "string.deleted": "#F04747",      // --code-deleted
  "string.changed": "#72A0E0",      // --code-changed
};
for (const [token, foreground] of Object.entries(ROLE_OVERRIDES)) {
  const rule = syntaxRules.get(token);
  if (rule) rule.foreground = foreground;
}

/**
 * Markdown, in the editor's own tokens.
 *
 * Monaco's Markdown tokenizer paints inline code (`npm ci`, a path in backticks)
 * as `variable`, the scope every language shares — and the palette paints
 * `variable` in the default ink. So the Edit panel showed a path or a command as
 * plain text while the Source panel and the preview painted it in the palette's
 * code green. The `.md` scope is the narrow fix: only Markdown's inline code
 * moves, and the language's own variables stay the default ink.
 *
 * A heading is not in this table on purpose: Monarch spells every `#` heading,
 * at every level, one `keyword.md`, so the level cannot come from a token rule.
 * `lib/editor/markdown-headings.ts` reads the levels from the model and
 * `CodeEditor` paints them with the palette's `--heading-level-N` ink.
 */
const MARKDOWN_ROLES = {
  "variable.md": "#AAD94C",         // --md-inline-code: the Source panel's green
  "string.target.md": "#59C2FF",    // --md-link: a {label} reference
};
for (const [token, foreground] of Object.entries(MARKDOWN_ROLES)) {
  const rule = syntaxRules.get(token);
  if (rule) rule.foreground = foreground;
  else syntaxRules.set(token, { token, foreground });
}

/** Syntax colours for the token classes the read view (Prism/react-syntax-
 *  highlighter) and any CSS-only fallback use. Keyed by the token class name. */
function scopeColor(scope) {
  for (const entry of [...tokenColors].reverse()) {
    const scopes = Array.isArray(entry.scope) ? entry.scope : String(entry.scope ?? "").split(",");
    for (const raw of scopes) {
      const s = raw.trim();
      if (s === scope && entry.settings?.foreground) return entry.settings.foreground;
    }
  }
  return colors["editor.foreground"];
}

const SYNTAX = {
  comment: scopeColor("comment"),
  keyword: scopeColor("keyword"),
  keywordControl: scopeColor("keyword.control"),
  operator: scopeColor("keyword.operator"),
  storage: scopeColor("storage"),
  string: scopeColor("string"),
  regexp: scopeColor("string.regexp"),
  number: scopeColor("constant.numeric"),
  constant: scopeColor("constant.language"),
  symbol: scopeColor("constant.other.symbol"),
  function: scopeColor("entity.name.function"),
  class: scopeColor("entity.name.type"),
  type: scopeColor("support.type"),
  property: scopeColor("variable.member"),
  variable: scopeColor("variable"),
  parameter: scopeColor("variable.parameter"),
  tag: scopeColor("entity.name.tag"),
  attribute: scopeColor("entity.other.attribute-name"),
  punct: scopeColor("punctuation"),
  link: scopeColor("markup.underline.link"),
  inserted: scopeColor("markup.inserted"),
  deleted: scopeColor("markup.deleted"),
  changed: scopeColor("markup.changed"),
  invalid: scopeColor("invalid"),
};

/**
 * The languages the Edit panel tokenizes itself (`lib/editor/app-grammars.ts`),
 * because Monaco ships no tokenizer for them: `json`, `diff`, `makefile`,
 * `erlang`, `groovy`, `vim`. Without a tokenizer those files are drawn in the
 * editor's default ink while the `Source` panel of the same file — Prism, which
 * knows all of them — is coloured, so a `package.json` opened in `Edit` was one
 * flat colour. That is the disagreement these rules close.
 *
 * Every scope a grammar emits is painted here, from the role the read view's
 * table gives the same construct: a JSON key is Prism's `property` and so the
 * property rose, a value is `string` and so the string green, `true` and a
 * number are the constant, an added patch line is the palette's inserted green
 * and a removed one its deleted red. The rules are written fully qualified
 * (`property.json`, `inserted.diff`) so the theme states what the editor paints
 * and a base theme's own rule for a bare `inserted` cannot reach in.
 *
 * Nothing is hand-listed: the scopes are read out of the grammars, and a scope
 * with no palette role and no colour here fails the build, so a grammar cannot
 * add a construct that lands in the default ink.
 */
/** A scope the palette has no role word for, by its first word: the patch's own
 *  three, in the ink the read view paints an addition, a removal and a change. */
const APP_GRAMMAR_COLORS = {
  inserted: SYNTAX.inserted,
  deleted: SYNTAX.deleted,
  changed: SYNTAX.changed,
};

/** The scopes one grammar emits, fully qualified with its `tokenPostfix`. */
function appGrammarScopes(grammar) {
  const postfix = grammar.monarch.tokenPostfix ?? "";
  const scopes = new Set();
  const collect = (action) => {
    if (typeof action === "string") {
      scopes.add(action);
      return;
    }
    if (!action || typeof action !== "object") return;
    // An array action is one action per capture group — a JSON key and the colon
    // after it, painted by different rules.
    if (Array.isArray(action)) {
      for (const part of action) collect(part);
      return;
    }
    if (typeof action.token === "string") scopes.add(action.token);
    for (const branch of Object.values(action.cases ?? {})) collect(branch);
  };
  for (const rules of Object.values(grammar.monarch.tokenizer ?? {})) {
    for (const rule of rules) {
      // The third element of a rule is a state name (`@pop`, `@comment`), never
      // a scope; `@rematch` and "" mean "no colour", and are not scopes either.
      collect(rule[1]);
    }
  }
  return [...scopes]
    .filter((scope) => scope && !scope.startsWith("@"))
    .map((scope) => `${scope}${postfix}`)
    .sort();
}

/** The palette rule a scope falls back to: Monaco matches a token by scope
 *  prefix, so `property.quote.json` is painted by the `property` rule and
 *  `keyword.operator.makefile` by `keyword.operator` — the longest prefix that
 *  the palette names. A role the app declares (`ROLE_OVERRIDES`) counts even
 *  when the vendored theme has no rule for it: the app's table is the palette,
 *  and it names `annotation` and the Markdown roles the theme does not.
 *
 *  `identifier` is Monaco's name for a function or class declaration name, and
 *  the app's table paints it in the function amber; a grammar that colours a
 *  call writes `identifier`, not `function`, for the same reason. */
function paletteRoleOf(scope) {
  const parts = scope.split(".");
  for (let end = parts.length - 1; end >= 1; end -= 1) {
    const candidate = parts.slice(0, end).join(".");
    const rule = syntaxRules.get(candidate);
    if (rule) return rule;
    if (ROLE_OVERRIDES[candidate]) {
      return { token: candidate, foreground: ROLE_OVERRIDES[candidate] };
    }
  }
  return null;
}

for (const grammar of Object.values(APP_GRAMMARS)) {
  for (const scope of appGrammarScopes(grammar)) {
    if (syntaxRules.has(scope)) continue;
    const role = paletteRoleOf(scope);
    if (role) {
      syntaxRules.set(scope, {
        token: scope,
        foreground: role.foreground,
        ...(role.fontStyle ? { fontStyle: role.fontStyle } : {}),
      });
      continue;
    }
    const colour = APP_GRAMMAR_COLORS[scope.split(".")[0]];
    if (!colour) {
      throw new Error(
        `lib/editor/app-grammars.ts: the ${grammar.id} grammar paints \`${scope}\`, `
        + "which the palette has no role for. Name the role in ROLE_OVERRIDES or the "
        + "colour in APP_GRAMMAR_COLORS, so the Edit panel and the read view agree.",
      );
    }
    syntaxRules.set(scope, { token: scope, foreground: colour });
  }
}

const hex = (value) => (typeof value === "string" && value.startsWith("#") ? value : null);
function rgba(value, alpha) {
  const h = hex(value);
  if (!h) return value;
  const digits = h.slice(1);
  const full = digits.length === 3 ? digits.split("").map((d) => d + d).join("") : digits;
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16));
  const sourceAlpha = full.length === 8 ? Number.parseInt(full.slice(6, 8), 16) / 255 : 1;
  return `rgba(${r}, ${g}, ${b}, ${Math.round(sourceAlpha * alpha * 1000) / 1000})`;
}

/** The editor surface, in the app's palette.
 *
 *  The vendored theme names the same family — page, ink, current line,
 *  selection, caret, whitespace, guides, gutter — and its values are the darker
 *  Ayu variants and grays the app does not use. The app's palette (the
 *  `--editor-*` tokens in app/native-theme.css, which paint the file panel, the
 *  source view and the Markdown preview) is the source of truth, so Monaco's
 *  chrome is written from the same values: the page #1e1e1e, the ink #bfbdb6,
 *  the current line #262626, the selection #409fff4d and the inactive one
 *  #409fff21, the caret #e6b450, whitespace and the gutter #6c738099, the guides
 *  #6c738033 with #6c738080 for the active one. A file opened in the editor, read
 *  in the source view and previewed as Markdown is one surface with one caret.
 *
 *  The page is the app's neutral #1e1e1e, not the vendored theme's blue-black
 *  #0b0e14 (2026-12, by request), and the plates that sit on the page move with
 *  it: the current line #262626, the widget card #2b2b2d with its #3a3a3a
 *  hairline, the chosen row #333333 — every one a step **above** the page, since
 *  on a night page a plate is a lift. Keep these numbers equal to the stylesheet's
 *  `--editor-bg`, `--editor-current-line`, `--editor-suggest-plate`,
 *  `--editor-suggest-border` and `--editor-plate-selected`:
 *  `lib/ayu-palette.test.mjs` fails the pair on a drift, and a drift is the `Edit`
 *  tab painting one surface while the `Source` tab paints another.
 */
const EDITOR_SURFACE_OVERRIDES = {
  "editor.background": "#1e1e1e",
  "editor.foreground": "#bfbdb6",
  "editorLineNumber.foreground": "#6c738099",
  "editorLineNumber.activeForeground": "#6c7380e6",
  "editorCursor.foreground": "#e6b450",
  "editor.selectionBackground": "#409fff4d",
  "editor.inactiveSelectionBackground": "#409fff21",
  "editor.selectionHighlightBackground": "#409fff21",
  "editor.wordHighlightBackground": "#409fff21",
  "editor.lineHighlightBackground": "#262626",
  "editorWhitespace.foreground": "#6c738099",
  "editorIndentGuide.background1": "#6c738033,#6c738033,#6c738080",
  "editorIndentGuide.activeBackground1": "#6c738080",
  "editorGutter.background": "#1e1e1e",
  "editorBracketMatch.background": "#409fff21",
  "editorBracketMatch.border": "#e6b450",
  "editorGutter.foreground": "#6c738099",
  "editorGutter.foregroundIsActive": "#6c7380e6",
  // The diff editor's washes, from the vendored theme. The file panel's Diff tab
  // is Monaco's diff editor (components/MonacoDiffView.tsx), and these are the
  // hues it paints an inserted and a removed line with on the dark page. They
  // must be hex+alpha: Monaco's theme service runs every color through
  // Color.fromHex, and an rgba() string parses to nothing and falls back to its
  // own red — measured: the whole diff washed red.
  "diffEditor.insertedTextBackground": "#7fd9621f",
  "diffEditor.removedTextBackground": "#f26d781f",
  "diffEditor.insertedLineBackground": "#7fd9621f",
  "diffEditor.removedLineBackground": "#f26d781f",
  // Bracket pairs, in the palette's accents. Monaco's own defaults are gold,
  // magenta and blues the palette does not use, and they show up as bright spans
  // in every file with brackets.
  "editorBracketHighlight.foreground1": "#FFB454",
  "editorBracketHighlight.foreground2": "#D2A6FF",
  "editorBracketHighlight.foreground3": "#59C2FF",
  "editorBracketHighlight.foreground4": "#AAD94C",
  "editorBracketHighlight.foreground5": "#F07178",
  "editorBracketHighlight.foreground6": "#95E6CB",
  "editorBracketHighlight.unexpectedBracket.foreground": "#F04747",
  // Guides: the palette's indent guide, the active one brighter — the tone the
  // Markdown preview gives a nested list as its rail.
  "editorGuides.indentation": "#6c738033",
  "editorGuides.highlightedIndentation": "#6c738080",
  "editorGuides.bracketPairs": "#6c738033",
  "editorGuides.highlightedBracketPairs": "#6c738080",
  "editorGuides.indentationAndBracketPairs": "#6c738033",
  "editorGuides.highlightedIndentationAndBracketPairs": "#6c738080",
  "editorGuideType.indent": "#6c738033",
  "editorGuideType.activeIndent": "#6c738080",
  "editorGuideType.bracketPair": "#6c738033",
  "editorGuideType.activeBracketPair": "#6c738080",
  "editor.findMatchBackground": "#e6b45033",
  "editor.findMatchHighlightBackground": "#409fff33",
  "editorWidget.background": "#2b2b2d",
  "editorWidget.border": "#3a3a3a",
  "editorSuggestWidget.background": "#2b2b2d",
  "editorSuggestWidget.border": "#3a3a3a",
  "editorSuggestWidget.highlightForeground": "#FFB454",
  "editorSuggestWidget.selectedBackground": "#333333",
  "editorHoverWidget.background": "#2b2b2d",
  "editorHoverWidget.border": "#3a3a3a",
  "scrollbarSlider.background": "rgba(108, 115, 128, 0.36)",
  "scrollbarSlider.hoverBackground": "rgba(108, 115, 128, 0.5)",
  "scrollbarSlider.activeBackground": "rgba(108, 115, 128, 0.6)",
};

const monacoColors = {
  "editor.background": colors["editor.background"],
  "editor.foreground": colors["editor.foreground"],
  "editorLineNumber.foreground": colors["editorLineNumber.foreground"],
  "editorLineNumber.activeForeground": colors["editorLineNumber.activeForeground"],
  "editorCursor.foreground": colors["editorCursor.foreground"],
  "editor.selectionBackground": colors["editor.selectionBackground"],
  "editor.selectionHighlightBackground": colors["editor.selectionHighlightBackground"],
  "editor.wordHighlightBackground": colors["editor.wordHighlightBackground"],
  "editor.lineHighlightBackground": colors["editor.lineHighlightBackground"],
  "editorIndentGuide.background1": colors["editorIndentGuide.background1"],
  "editorIndentGuide.activeBackground1": colors["editorIndentGuide.activeBackground1"],
  "editorGutter.background": colors["editorGutter.background"],
  "editorGutter.addedBackground": colors["editorGutter.addedBackground"],
  "editorGutter.modifiedBackground": colors["editorGutter.modifiedBackground"],
  "editorGutter.deletedBackground": colors["editorGutter.deletedBackground"],
  "editorBracketMatch.background": colors["editorBracketMatch.background"],
  "editorBracketMatch.border": colors["editorBracketMatch.border"],
  "editor.findMatchBackground": colors["editor.findMatchBackground"],
  "editorWidget.background": colors["editorWidget.background"],
  "editorWidget.border": colors["editorWidget.border"],
  "editorSuggestWidget.background": colors["editorSuggestWidget.background"],
  "editorSuggestWidget.border": colors["editorSuggestWidget.border"],
  "editorSuggestWidget.foreground": colors["editorSuggestWidget.foreground"],
  "editorSuggestWidget.highlightForeground": colors["editorSuggestWidget.highlightForeground"],
  "editorSuggestWidget.selectedBackground": colors["editorSuggestWidget.selectedBackground"],
  "editorHoverWidget.background": colors["editorHoverWidget.background"],
  "editorHoverWidget.border": colors["editorHoverWidget.border"],
  "editorWhitespace.foreground": colors["editorWhitespace.foreground"],
  "scrollbarSlider.background": rgba(colors["editorScrollbarSlider.background"], 1),
  "scrollbarSlider.hoverBackground": rgba(colors["editorScrollbarSlider.hoverBackground"], 1),
  "scrollbarSlider.activeBackground": rgba(colors["editorScrollbarSlider.activeBackground"], 1),
  ...EDITOR_SURFACE_OVERRIDES,
};

/**
 * The light theme: the `Source` panel's palette, in Monaco's words.
 *
 * Ayu Monokai is a dark theme, so the vendored file answers only the dark page.
 * The app's light palette is spelled the same way in `app/native-theme.css`: the
 * same roles (`--code-keyword`, `--code-string`, …) darkened for paper, and the
 * same editor surface (`--editor-bg`, `--editor-current-line`, …). The `Source`
 * panel, the Markdown preview and a fenced block all paint `var(--code-…)`, so in
 * light mode they are light — and the `Edit` panel, painted from this generated
 * dark theme alone, stayed the dark card on a light page: one file, one reader,
 * two moods, and the panel that costs the most attention is the one that does not
 * follow the theme.
 *
 * So the light theme is not a second palette: every hue is a token of the light
 * block, read out of the stylesheet at generation time, and the token a dark rule
 * falls to is named by the dark hue it carries. A hue with no light token stops
 * the generator, so a role cannot arrive in the editor alone.
 */
const CSS_FILE = path.join(ROOT, "app/native-theme.css");
/** One palette block's custom properties, and `var(--x)` followed to its value. */
function readPaletteBlock(selectorText) {
  const css = readFileSync(CSS_FILE, "utf8");
  const blocks = [...css.matchAll(/(^|\n)([^\n{}]+)\{([^}]*)\}/g)]
    .map((match) => ({ selector: match[2].trim(), body: match[3] }))
    .filter((block) => block.selector === selectorText && block.body.includes("--code-keyword:"));
  if (blocks.length !== 1) {
    throw new Error(
      `app/native-theme.css: expected exactly one \`${selectorText}\` palette block with the `
      + `--code-keyword role, found ${blocks.length}. The light editor theme is built from it.`,
    );
  }
  const tokens = new Map();
  for (const match of blocks[0].body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens.set(match[1], match[2].trim());
  }
  return {
    /** The token's value, with `var(--other)` followed inside the same block. */
    value(name) {
      const seen = new Set();
      let value = tokens.get(name);
      while (typeof value === "string") {
        const reference = /^var\((--[a-z0-9-]+)\)$/.exec(value.trim());
        if (!reference || seen.has(reference[1])) break;
        seen.add(reference[1]);
        value = tokens.get(reference[1]);
      }
      if (!value) {
        throw new Error(`app/native-theme.css: the \`${selectorText}\` block has no \`${name}\` token.`);
      }
      return value;
    },
  };
}
const lightPalette = readPaletteBlock(":root");

/** The dark hue a rule carries → the light block's token for the same role. The
 *  list is closed on purpose: a rule in a hue not named here stops the generator,
 *  so the light editor cannot quietly paint a role the paper palette has no ink
 *  for (and the `Source` panel, which paints by role, has no second opinion). */
const LIGHT_ROLE_BY_DARK_HEX = {
  "#646f73": "--code-comment",     // the comment tone, blended opaque
  "#acb6bf": "--code-comment",     // …and the same tone unblended
  "#aad94c": "--code-string",
  "#d2a6ff": "--code-constant",
  "#bfbdb6": "--code-fg",          // the document ink: variables, delimiters, emphasis
  "#f07178": "--code-property",    // a member, a JSON key, a markup tag
  "#ff8f40": "--code-keyword",     // keywords, storage, `this`, bold
  "#b3ae9c": "--code-operator",
  "#ffb454": "--code-function",    // a declaration name, an attribute, a decorator
  "#59c2ff": "--code-type",        // types, classes, a link
  "#95e6cb": "--code-regexp",      // the teal bracket pair, the regexp hue
  "#98e6c2": "--code-inserted",
  "#7fd962": "--code-inserted",
  "#f04747": "--code-deleted",
  "#f26d78": "--code-deleted",
  "#72a0e0": "--code-changed",
  "#73b8ff": "--code-changed",
};

/** The light ink for one token rule, from the dark hue the rule carries. */
function lightForegroundOf(rule) {
  const dark = String(rule.foreground).toLowerCase();
  const token = LIGHT_ROLE_BY_DARK_HEX[dark];
  if (!token) {
    throw new Error(
      `the light palette has no ink for the rule \`${rule.token}\` (dark ${rule.foreground}). `
      + "Name the role in LIGHT_ROLE_BY_DARK_HEX and the token in app/native-theme.css, so the "
      + "`Edit` panel and the `Source` panel keep painting one palette.",
    );
  }
  const value = lightPalette.value(token).trim();
  // A token may name an `rgba(...)` plate (the paper palette is generous with
  // alpha). A token *rule* is a flat colour — Monaco writes it into a class — so a
  // translucent ink is blended onto the paper it will be read on, the same way the
  // comment tone is handed to the dark theme opaque.
  return opaqueOnPaper(value, lightPalette.value("--editor-bg"));
}

/** `#hex[aa]` / `rgba(…)` over a base colour, as one opaque `#rrggbb`. */
function opaqueOnPaper(value, base) {
  const parse = (input) => {
    const hex = /^#([0-9a-f]{6})(?:([0-9a-f]{2}))?$/i.exec(input.trim());
    if (hex) {
      return {
        rgb: [0, 2, 4].map((i) => Number.parseInt(hex[1].slice(i, i + 2), 16)),
        alpha: hex[2] ? Number.parseInt(hex[2], 16) / 255 : 1,
      };
    }
    const rgb = /rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*(?:[,/]\s*([0-9.]+)\s*)?\)/i.exec(input.trim());
    if (rgb) {
      return {
        rgb: [1, 2, 3].map((i) => Number.parseInt(rgb[i], 10)),
        alpha: rgb[4] === undefined ? 1 : Number.parseFloat(rgb[4]),
      };
    }
    throw new Error(`the light palette's \`${value}\` is not a colour Monaco can be handed`);
  };
  const source = parse(value);
  if (source.alpha >= 1) {
    return `#${source.rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  }
  const paper = parse(base);
  const mixed = source.rgb.map((c, i) => Math.round(c * source.alpha + paper.rgb[i] * (1 - source.alpha)));
  return `#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

const lightMonacoRules = [...syntaxRules.values()].map((rule) => ({
  token: rule.token,
  foreground: lightForegroundOf(rule),
  ...(rule.fontStyle ? { fontStyle: rule.fontStyle } : {}),
}));

/** The editor surface on paper. The keys are Monaco's, the values are the light
 *  block's tokens — the same page, current line, selection, caret, guides and
 *  gutter the file panel and the `Source` view already paint. Where the light
 *  block names no role (a find match's plate), the value is the paper's
 *  own step and is said so here, because the editor must not be the one place
 *  that keeps a dark plate on a light page. */
const light = (token) => lightPalette.value(token).trim();

/**
 * An `rgba(r, g, b, a)` plate as the hex+alpha Monaco's theme service can read.
 * Every color in a theme runs through `Color.fromHex`, which reads `#rgb`, `#rrggbb`
 * and `#rrggbbaa` and nothing else: an `rgba(...)` string parses to nothing there and
 * falls back to Monaco's own red — measured: the whole diff washed red, the find card's
 * 2px resize rail painted solid red beside the input box, the indent guides red on a
 * light page. The paper palette names its translucent plates in rgba, so every value in
 * the light theme is converted on the way out (the whole table, because one raw wash
 * left in the table is a red surface somewhere on the page). Multi-part values —
 * `editorIndentGuide.background1` names a series — are converted part by part.
 */
const rgbaToHexAlpha = (value) => {
  const hex = (n) => Math.round(Number(n)).toString(16).padStart(2, "0");
  return String(value).replace(
    /rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)/g,
    (_match, r, g, b, a) => `#${hex(r)}${hex(g)}${hex(b)}${hex(Math.round(Math.min(1, Math.max(0, Number(a))) * 255))}`,
  );
};
const lightMonacoColorWashes = {
  "editor.background": light("--editor-bg"),
  "editor.foreground": light("--editor-fg"),
  "editorLineNumber.foreground": light("--editor-line-number"),
  "editorLineNumber.activeForeground": light("--editor-line-number-active"),
  "editorCursor.foreground": light("--editor-cursor"),
  "editor.selectionBackground": light("--editor-selection"),
  "editor.inactiveSelectionBackground": light("--editor-selection-inactive"),
  // The plate the cursor raises: a selection that is only a hint (the places in the
  // file matching the selection, the word the caret is on) is the plate role, not the
  // selection role — one ink for "this is the thing your cursor is talking about".
  "editor.selectionHighlightBackground": light("--editor-highlight-plate"),
  "editor.wordHighlightBackground": light("--editor-highlight-plate"),
  "editor.lineHighlightBackground": light("--editor-current-line"),
  "editorWhitespace.foreground": light("--editor-whitespace"),
  "editorIndentGuide.background1": `${light("--editor-indent-guide")},${light("--editor-indent-guide")},${light("--editor-indent-active-guide")}`,
  "editorIndentGuide.activeBackground1": light("--editor-indent-active-guide"),
  "editorGutter.background": light("--editor-bg"),
  "editorGutter.foreground": light("--editor-line-number"),
  "editorGutter.foregroundIsActive": light("--editor-line-number-active"),
  "editorGutter.addedBackground": light("--diff-added"),
  "editorGutter.modifiedBackground": light("--code-changed"),
  "editorGutter.deletedBackground": light("--diff-deleted"),
  // The plate a bracket pair wears when the caret sits next to it is the same plate
  // role the words wear, so a bracket, a word and a selection hint answer the cursor
  // with one colour; `app/native-theme.css` paints the matched bracket from the same
  // token, so `Edit` and `Source` cannot drift.
  "editorBracketMatch.background": light("--editor-highlight-plate"),
  "editorBracketMatch.border": light("--code-function"),
  // Find and replace: the card's own plates, read out of the paper palette. The hit
  // the reader is on is one step deeper than the other hits, and the current hit's border
  // is the same ink as its plate — Monaco gives the current hit a 2px border, and a border
  // in a second hue draws a frame around a plate that is one rectangle.
  "editor.findMatchBackground": light("--editor-find-plate-current"),
  "editor.findMatchBorder": light("--editor-find-plate-current"),
  "editor.findMatchHighlightBackground": light("--editor-find-plate-match"),
  // The 2px rail at the find card's left edge is Monaco's resize sash, painted from
  // this key with `editorWidget.border` as its fallback. Unnamed, the rail is the widget
  // hairline; on paper it is the platform's blue, so the card shows where its parts
  // begin.
  "editorWidget.resizeBorder": light("--editor-find-rail"),
  // The widgets are the page's own card: the surface, the page's hairline, a row
  // pressed one step, the function hue on the matched letters. The completion card is
  // the widget the palette names by its own roles: `--editor-suggest-plate` is a card
  // lying a hair above the editor's page, `--editor-suggest-border` the lighter
  // hairline that goes with that elevation, and the completion rule in
  // `app/native-theme.css` paints both tokens — the card, Monaco's theme and the page
  // are one value, in both themes.
  "editorWidget.background": light("--surface"),
  "editorWidget.border": light("--editor-border"),
  "editorSuggestWidget.background": light("--editor-suggest-plate"),
  "editorSuggestWidget.border": light("--editor-suggest-border"),
  "editorSuggestWidget.foreground": light("--editor-fg"),
  "editorSuggestWidget.highlightForeground": light("--code-function"),
  // The row the reader is choosing, in the platform's periwinkle — the palette's
  // `--editor-plate-selected`, one step above the plate the cursor raises. The theme
  // must carry its plain colour and not a `var()` for exactly one reason: Monaco
  // writes a row's plate as a literal into the stylesheet it generates for a list at
  // runtime (`listWidget.js`: `.monaco-list<list-idN> … .monaco-list-row.focused
  // { background-color: … }`), so a row has no painter but this value, and a
  // stylesheet cannot be pointed at a `var(--…)` there. The card's plate and hairline
  // are painted by the sheet as tokens; a chosen row is read out of this role here,
  // pinned by `lib/ayu-palette.test.mjs`.
  "editorSuggestWidget.selectedBackground": light("--editor-plate-selected"),
  "editorHoverWidget.background": light("--surface"),
  "editorHoverWidget.border": light("--editor-border"),
  // The completion list's rows, in the same periwinkle: the list is a popover of the
  // app, and a row that highlights in a Monaco-only gray is the widget that reads
  // least like everything else in the window. All four keys are one band on purpose:
  // `list.focusBackground` is the plate of the row the keys are on while the list
  // itself has focus, and the two selection keys are a chosen row's plate, so the
  // highlight does not change colour as focus moves between the editor and the list.
  "list.activeSelectionBackground": light("--editor-plate-selected"),
  "list.inactiveSelectionBackground": light("--editor-plate-selected"),
  "list.focusBackground": light("--editor-plate-selected"),
  "list.hoverBackground": light("--bg-hover"),
  "list.highlightForeground": light("--code-function"),
  "list.foreground": light("--editor-fg"),
  "editorScrollbarSlider.background": light("--scroll-thumb"),
  "editorScrollbarSlider.hoverBackground": light("--scroll-thumb"),
  "editorScrollbarSlider.activeBackground": light("--scroll-thumb"),
  "scrollbarSlider.background": light("--scroll-thumb"),
  "scrollbarSlider.hoverBackground": "rgba(110, 110, 110, 0.45)",
  "scrollbarSlider.activeBackground": "rgba(110, 110, 110, 0.58)",
  // Bracket pairs walk the paper palette's roles, in the order the dark theme walks
  // the Ayu ones: function, constant, type, string, property, regexp.
  "editorBracketHighlight.foreground1": light("--code-function"),
  "editorBracketHighlight.foreground2": light("--code-constant"),
  "editorBracketHighlight.foreground3": light("--code-type"),
  "editorBracketHighlight.foreground4": light("--code-string"),
  "editorBracketHighlight.foreground5": light("--code-property"),
  "editorBracketHighlight.foreground6": light("--code-regexp"),
  "editorBracketHighlight.unexpectedBracket.foreground": light("--code-deleted"),
  // Guides, in the paper's own rail and its active step — the tone the Markdown
  // preview gives a nested list.
  "editorGuides.indentation": light("--editor-indent-guide"),
  "editorGuides.highlightedIndentation": light("--editor-indent-active-guide"),
  "editorGuides.bracketPairs": light("--editor-indent-guide"),
  "editorGuides.highlightedBracketPairs": light("--editor-indent-active-guide"),
  "editorGuides.indentationAndBracketPairs": light("--editor-indent-guide"),
  "editorGuides.highlightedIndentationAndBracketPairs": light("--editor-indent-active-guide"),
  "editorGuideType.indent": light("--editor-indent-guide"),
  "editorGuideType.activeIndent": light("--editor-indent-active-guide"),
  "editorGuideType.bracketPair": light("--editor-indent-guide"),
  "editorGuideType.activeBracketPair": light("--editor-indent-active-guide"),
  // The patch's gutter and text, in the file panel's own diff inks. The paper
  // palette names these plates in rgba; the table below is converted on the way out,
  // because a raw rgba() washes whatever Monaco paints with it (the diff, once, red).
  "diffEditor.insertedTextBackground": light("--diff-added-bg"),
  "diffEditor.removedTextBackground": light("--diff-deleted-bg"),
  "diffEditor.insertedLineBackground": light("--diff-added-bg"),
  "diffEditor.removedLineBackground": light("--diff-deleted-bg"),
  "textLink.foreground": light("--md-link"),
};

/** The light theme's color table, in the only notation Monaco's theme service reads.
 *  Conversion happens once, over the whole table, so a wash added to the block above
 *  in the palette's own notation cannot reach the page as Monaco's fallback red. */
const lightMonacoColors = Object.fromEntries(
  Object.entries(lightMonacoColorWashes).map(([key, value]) => [key, rgbaToHexAlpha(value)]),
);

const cssVariables = {
  ...CSS_VARS,
  ...Object.fromEntries(
    Object.entries(SYNTAX).map(([key, value]) => [
      `syn-${key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())}`,
      value,
    ]),
  ),
};
const cssBlock = Object.entries(cssVariables)
  .map(([key, value]) => `  --${key}: ${value};`)
  .join("\n");

const out = [
  "// GENERATED by scripts/build-ayu-monokai.mjs - do not edit.",
  `// Source: vendor/ayu-monokai/Ayu Monokai-color-theme.json ("${theme.name}").`,
  "// The editor, its completion menu, the read view and the file panel chrome read",
  "// these values, so the palette exists in exactly one place.",
  "",
  `export const AYU_MONOKAI_NAME = ${JSON.stringify(theme.name)};`,
  "",
  `/** The light theme's display name: the paper palette, in the app's own words. */`,
  `export const AYU_MONOKAI_LIGHT_NAME = ${JSON.stringify("Pi Desk Light")};`,
  "",
  `export const ayuMonokaiColors = ${JSON.stringify(CSS_VARS, null, 2)} as const;`,
  "",
  `export const ayuMonokaiSyntax = ${JSON.stringify(SYNTAX, null, 2)} as const;`,
  "",
  "/** Monaco's colors section, straight from the theme's colorCustomizations. */",
  `export const ayuMonokaiMonacoColors = ${JSON.stringify(monacoColors, null, 2)} as const;`,
  "",
  "/** Monaco token rules, in theme order (Monaco matches a rule by scope prefix). */",
  "export interface EditorTokenRule { token: string; foreground: string; fontStyle?: string }",
  "",
  `export const ayuMonokaiMonacoRules: EditorTokenRule[] = ${JSON.stringify([...syntaxRules.values()], null, 2)};`,
  "",
  "/**",
  " * The same rules on the paper palette: every hue is a `--code-*` / `--editor-*`",
  " * token of `app/native-theme.css`'s light block, so the `Edit` panel in a light",
  " * theme paints exactly what the `Source` panel's Prism sheet paints on the same",
  " * page. Built by the generator, never hand-written.",
  " */",
  `export const ayuMonokaiLightMonacoColors = ${JSON.stringify(lightMonacoColors, null, 2)} as const;`,
  "",
  `export const ayuMonokaiLightMonacoRules: EditorTokenRule[] = ${JSON.stringify(lightMonacoRules, null, 2)};`,
  "",
  "/** CSS custom properties for the file panel scope, ready to paste into CSS. */",
  "export const ayuMonokaiCssBlock = `",
  cssBlock,
  "`;",
  "",
].join("\n");

mkdirSync(path.join(ROOT, "lib/editor"), { recursive: true });
writeFileSync(path.join(ROOT, "lib/editor/ayu-monokai.ts"), out);
console.log(
  `lib/editor/ayu-monokai.ts: ${Object.keys(CSS_VARS).length} ui colours, ${syntaxRules.size} token rules`,
);
