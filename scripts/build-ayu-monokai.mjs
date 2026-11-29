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
 *  chrome is written from the same values: the page #0b0e14, the ink #bfbdb6,
 *  the current line #131721, the selection #409fff4d and the inactive one
 *  #409fff21, the caret #e6b450, whitespace and the gutter #6c738099, the guides
 *  #6c738033 with #6c738080 for the active one. A file opened in the editor, read
 *  in the source view and previewed as Markdown is one surface with one caret.
 */
const EDITOR_SURFACE_OVERRIDES = {
  "editor.background": "#0b0e14",
  "editor.foreground": "#bfbdb6",
  "editorLineNumber.foreground": "#6c738099",
  "editorLineNumber.activeForeground": "#6c7380e6",
  "editorCursor.foreground": "#e6b450",
  "editor.selectionBackground": "#409fff4d",
  "editor.inactiveSelectionBackground": "#409fff21",
  "editor.selectionHighlightBackground": "#409fff21",
  "editor.wordHighlightBackground": "#409fff21",
  "editor.lineHighlightBackground": "#131721",
  "editorWhitespace.foreground": "#6c738099",
  "editorIndentGuide.background1": "#6c738033,#6c738033,#6c738080",
  "editorIndentGuide.activeBackground1": "#6c738080",
  "editorGutter.background": "#0b0e14",
  "editorBracketMatch.background": "#409fff21",
  "editorBracketMatch.border": "#e6b450",
  "editorGutter.foreground": "#6c738099",
  "editorGutter.foregroundIsActive": "#6c7380e6",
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
  "editorWidget.background": "#131721",
  "editorWidget.border": "#1c212e",
  "editorSuggestWidget.background": "#131721",
  "editorSuggestWidget.border": "#1c212e",
  "editorSuggestWidget.highlightForeground": "#FFB454",
  "editorSuggestWidget.selectedBackground": "#161c28",
  "editorHoverWidget.background": "#131721",
  "editorHoverWidget.border": "#1c212e",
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
