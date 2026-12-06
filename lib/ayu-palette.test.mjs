import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * The editor palette, checked as a system and not as a picture.
 *
 * `e2e/ayu-theme.mjs` measures the ink a browser paints. This file guards the
 * structure that makes one picture possible, because a palette that drifts into
 * component files is invisible to a screenshot of one document:
 *
 *  1. every role token (`--code-*`, `--md-*`, `--editor-*`) is declared in both
 *     themes, so a light page and a dark page carry the same set of roles;
 *  2. nothing is painted with a colour the palette does not name: the Prism
 *     stylesheets reach the screen through CSS custom properties, and the file
 *     panel's Markdown, source and diff surfaces name the role tokens;
 *  3. the requested palette is present verbatim, so a re-tokening pass cannot
 *     quietly repaint the editor away from the theme it is built on;
 *  4. `lib/editor/ayu-monokai.ts` is generated, and its colours come from the
 *     vendored theme — editing it by hand breaks the one place the palette lives;
 *  5. the generated Monaco theme's surface colours agree with the CSS tokens for
 *     the same roles, so the editor and the panel around it are one surface.
 */
/** The notation Monaco's theme service can read. `Color.fromHex` knows `#rgb`,
 *  `#rrggbb` and `#rrggbbaa` and nothing else, so an `rgba(...)` handed to a theme
 *  parses to nothing and Monaco paints the surface in its own red — measured, once, as
 *  the whole diff, the find card's 2px rail and a light page's indent guides. The paper
 *  palette names its translucent plates in `rgba(...)`, so
 *  `scripts/build-ayu-monokai.mjs` converts the light table to hex+alpha on the way out.
 *  A surface pair is then one colour spelled in two notations, so the pairs below are
 *  compared after that same conversion — and the generated side is held to the
 *  notation, never to the raw wash. The conversion is a mirror of the generator's, so a
 *  drift in either direction (a hue, an alpha, a raw wash) still fails here. */
function rgbaToHexAlpha(value) {
  const hex = (n) => Math.round(Number(n)).toString(16).padStart(2, "0");
  return String(value).replace(
    /rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)/g,
    (_match, r, g, b, a) => `#${hex(r)}${hex(g)}${hex(b)}${hex(Math.round(Math.min(1, Math.max(0, Number(a))) * 255))}`,
  );
}
const comparableColor = (value) => rgbaToHexAlpha(value).trim().toLowerCase();

/** The vendored theme carries comments (the generator strips them); read it the
 *  same way so the check sees the same object the generator does. */
function readThemeJson(path) {
  const text = readFileSync(path, "utf8")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(text);
}

const CSS = readFileSync("app/native-theme.css", "utf8");const CODE_THEME = readFileSync("lib/code-theme.ts", "utf8");
const MONACO_THEME = readFileSync("lib/editor/ayu-monokai.ts", "utf8");
const GENERATOR = readFileSync("scripts/build-ayu-monokai.mjs", "utf8");
const VENDORED = readThemeJson("vendor/ayu-monokai/Ayu Monokai-color-theme.json");

/** The two palette blocks, found by what they declare: the file is long, and the
 *  selectors (`:root`, `html.dark`) repeat, so the roles are the handle. */
function blockContaining(marker) {
  const at = CSS.indexOf(marker);
  assert.ok(at >= 0, `app/native-theme.css declares ${marker} in its palette`);
  const open = CSS.lastIndexOf("{", at);
  let depth = 0;
  for (let i = open; i < CSS.length; i += 1) {
    if (CSS[i] === "{") depth += 1;
    if (CSS[i] === "}" && (depth -= 1) === 0) return CSS.slice(open, i);
  }
  assert.fail(`unbalanced block at ${marker}`);
}

const LIGHT = blockContaining("--editor-bg: #f4f4f7");
const DARK = blockContaining("--editor-bg: #1e1e1e");

const declared = (text) => new Set([...text.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
const roleNames = (text) => new Set([...text.matchAll(/(--(?:code|md|editor)-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
// Painted means: named in the sheet, or named as a role in the Prism stylesheet
// (lib/code-theme.ts paints the source view and a fenced block inline, from the
// same tokens). Both paths are the palette reaching the screen. The app's own
// roles (`--text`, `--text-muted`) are not the palette's and are checked where
// Prism is: every colour it paints must be declared in both themes.
const rolesUsed = new Set([
  ...CSS.matchAll(/var\((--(?:code|md|editor)-[a-z0-9-]+)[),]/g),
  ...CODE_THEME.matchAll(/"var\((--(?:code|md|editor)-[a-z0-9-]*)\)"/g),
  // The generator is a painter too, and the only painter for some roles: Monaco
  // writes a completion row's plate as a literal into the stylesheet it generates for
  // a list at runtime (`listWidget.js`), so no sheet rule can point that plate at a
  // `var(--…)` — the palette reaches it when `build-ayu-monokai.mjs` reads the role and
  // puts its colour in the theme. A role read there is painted, not a second source.
  ...GENERATOR.matchAll(/\blight\("(--(?:code|md|editor)-[a-z0-9-]+)"\)/g),
].map((m) => m[1]));

test("every syntax, Markdown and editor role token is declared in both themes", () => {
  const light = roleNames(LIGHT);
  const dark = roleNames(DARK);
  // A role may be spelled once, outside both blocks, when its value is a role
  // that already follows the theme (`--code-surface: var(--bg-panel)`) — one
  // declaration, two themes. Anything theme-specific belongs in both blocks.
  const shared = new Set([...roleNames(CSS)].filter((role) => !light.has(role) && !dark.has(role)));
  assert.ok(rolesUsed.size >= 30, `the palette's roles paint the sheet (${rolesUsed.size} names)`);
  for (const role of rolesUsed) {
    const inShared = shared.has(role);
    assert.ok(inShared || light.has(role), `${role} is used but not declared for a light page`);
    assert.ok(inShared || dark.has(role), `${role} is used but not declared for a dark page`);
  }
  // The chart's rules are in media queries, so the loop above — which reads only
  // the two theme blocks — cannot see the roles they paint. They are checked here.
  const chartRoles = new Set(
    [...CSS.matchAll(/\.task-usage[^{]*\{[^}]*?\bvar\((--[a-z0-9-]+)\)/gs)].map((m) => m[1]),
  );
  assert.ok(chartRoles.size >= 12, `the chart paints with the palette's roles (${chartRoles.size} names)`);
  const everyDeclared = declared(CSS);
  for (const role of chartRoles) {
    assert.ok(everyDeclared.has(role), `${role} is painted by the chart but declared nowhere`);
  }
  const chartLiterals = [...CSS.matchAll(/\.task-usage[^{]*\{[^}]*?color:\s*(#[0-9a-fA-F]{3,8}|rgba?\()/gs)]
    .map((m) => m[1]);
  assert.deepEqual(chartLiterals, [], "the chart paints with tokens, never literal colours");
  // The declarations are the palette; a role declared and never painted is a
  // second source of truth waiting to drift.
  for (const role of new Set([...light, ...dark])) {
    assert.ok(rolesUsed.has(role), `${role} is declared but never painted — drop it or use it`);
  }
});

test("the token chart colours with the app's own tokens", () => {
  // Flat rules only: the chart has no nesting, so a block is a rule.
  const chartRules = [...CSS.matchAll(/\.task-usage[^{}]*\{([^{}]*)\}/g)].map((m) => m[1]);
  assert.ok(chartRules.length >= 20, `the chart's rules are in the fork's sheet (${chartRules.length})`);
  const literals = chartRules.filter((body) => /#\h{3,8}\b|\brgba?\s*\(/.test(body));
  assert.deepEqual(literals, [], "a chart rule paints with a token, never a literal colour");
  // The app has 26 `--*-alpha` names, all derived the same way. The chart's washes
  // reuse the palette's own; minting a series-local alpha token is how a palette
  // grows a second source of truth.
  assert.ok(!/--(usage|task)[a-z-]*-alpha\s*:/.test(CSS), "the chart does not mint palette alpha tokens");

  // The two series colours are the page's own function pair, restated in both
  // palette blocks. They are not `var(--info)` / `var(--warning)`: `--info` is the
  // machine's accent wherever `AccentColor` is supported, and a chart series has
  // to be one fixed, distinguishable pair in every theme and every accent.
  for (const [theme, block] of [["light", LIGHT], ["dark", DARK]]) {
    const pair = block.match(/--usage-input:\s*([^;]+);\s*--usage-output:\s*([^;]+);/);
    assert.ok(pair, `the ${theme} palette block declares both chart series colours`);
    const input = pair[1].trim();
    const output = pair[2].trim();
    assert.match(input, /^#[0-9a-f]{6}$/i, `${theme}: the input series is a colour (${input})`);
    assert.match(output, /^#[0-9a-f]{6}$/i, `${theme}: the output series is a colour (${output})`);
    assert.notEqual(input, output, `${theme}: and the two series are distinguishable`);
    const info = block.match(/--info:\s*([^;]+);/)[1].trim();
    const warning = block.match(/--warning:\s*([^;]+);/)[1].trim();
    assert.deepEqual([input, output], [info, warning],
      `${theme}: the chart's pair is the page's own info and warning inks`);
  }
});

test("the Prism themes colour with role tokens, not literals", () => {
  const styles = CODE_THEME.slice(CODE_THEME.indexOf("const TEXT"));
  const literals = [...styles.matchAll(/color:\s*["'](#[0-9a-fA-F]{3,8}|rgba?\()/g)];
  assert.deepEqual(literals, [], "a Prism colour must be var(--…) so one palette paints every mode");
  const named = [...styles.matchAll(/const [A-Z_]+ = "(var\(--[a-z0-9-]+\))"/g)].map((m) => m.slice(1)[0].slice(4, -1));
  assert.ok(named.length >= 20, `the roles are named up front (${named.length})`);
  const light = declared(LIGHT);
  const dark = declared(DARK);
  for (const value of named) {
    assert.ok(light.has(value) && dark.has(value), `${value} is painted by Prism, so both themes must declare it`);
  }
});

test("the palette the editor is built on is the palette the file names", () => {
  const requested = {
    // The page is the app's neutral #1e1e1e (2026-12, by request), not Ayu Monokai's
    // blue-black #0b0e14, and the current line is the step **above** it: on a night page
    // a plate is a lift. The hues below are the app's palette, restated here on purpose.
    "--editor-bg": "#1e1e1e",
    "--editor-fg": "#bfbdb6",
    "--editor-current-line": "#262626",
    "--editor-selection": "#409fff4d",
    "--editor-selection-inactive": "#409fff21",
    "--editor-cursor": "#e6b450",
    "--code-comment": "#ACB6BF8C",
    "--code-string": "#AAD94C",
    "--code-constant": "#D2A6FF",
    "--code-keyword": "#FF8F40",
    "--code-function": "#FFB454",
    "--code-type": "#59C2FF",
    "--md-heading": "#FFB454",
    "--md-strong": "#FF8F40",
    "--md-link": "#59C2FF",
    "--md-inline-code": "#AAD94C",
  };
  for (const [token, value] of Object.entries(requested)) {
    const pattern = new RegExp(`${token}:\\s*(${value}|var\\(--[a-z0-9-]+\\))\\s*:?.*?;`, "i");
    assert.ok(pattern.test(DARK), `${token} is ${value} on a dark page, as the palette names it`);
  }
});

test("the Monaco theme is generated, and its colours come from the vendored theme", () => {
  assert.match(MONACO_THEME, /^\/\/ GENERATED by scripts\/build-ayu-monokai\.mjs - do not edit\./);
  const rules = JSON.parse(MONACO_THEME.match(/ayuMonokaiMonacoRules: EditorTokenRule\[\] = (\[[\s\S]*?\n\]);/)[1]);
  assert.ok(rules.length > 20, `${rules.length} token rules`);
  const themeColors = new Set();
  for (const entry of VENDORED.tokenColors) {
    const foreground = entry.settings?.foreground;
    if (typeof foreground === "string") themeColors.add(foreground.toUpperCase());
  }
  for (const key of Object.keys(VENDORED.colors ?? {})) {
    const value = VENDORED.colors[key];
    if (typeof value === "string" && value.startsWith("#")) themeColors.add(value.toUpperCase());
  }
  // The generator re-points a role at the app's palette (`ROLE_OVERRIDES`),
  // names the editor surface (`EDITOR_SURFACE_OVERRIDES`) and spells the read
  // view's roles (`SYNTAX`); those are the only colours allowed beyond the
  // theme's own, and they are all in that part of the script.
  const overrides = GENERATOR.slice(GENERATOR.indexOf("const ROLE_OVERRIDES"), GENERATOR.indexOf("const monacoColors"));
  const allowed = new Set([
    ...themeColors,
    ...[...overrides.matchAll(/"(#[0-9a-fA-F]{3,8})"/g)].map((m) => m[1].toUpperCase()),
  ]);
  for (const rule of rules) {
    assert.ok(allowed.has(rule.foreground.toUpperCase()),
      `the rule for ${rule.token} paints ${rule.foreground}, which the theme and the generator's role table do not name`);
  }
});

test("the editor surface Monaco paints is the surface the panel paints", () => {
  const colors = JSON.parse(MONACO_THEME.match(/ayuMonokaiMonacoColors = (\{[\s\S]*?\n\}) as const;/)[1]);
  const pairs = [
    ["editor.background", "--editor-bg"],
    ["editor.foreground", "--editor-fg"],
    ["editor.lineHighlightBackground", "--editor-current-line"],
    ["editor.selectionBackground", "--editor-selection"],
    ["editor.inactiveSelectionBackground", "--editor-selection-inactive"],
    ["editorCursor.foreground", "--editor-cursor"],
  ];
  for (const [monacoColor, token] of pairs) {
    const fromCss = (DARK.match(new RegExp(`${token}:\\s*([^;]+);`)) ?? [])[1]?.trim();
    assert.ok(fromCss, `${token} is declared`);
    assert.equal(String(colors[monacoColor]).toLowerCase(), String(fromCss).toLowerCase(),
      `${monacoColor} is the panel's ${token}: the editor and the file panel are one surface`);
  }
});

test("the palette lives in one place: no component paints an editor colour", () => {
  const files = [
    "components/CodeEditor.tsx",
    "components/FileViewer.tsx",
    "components/MermaidBlock.tsx",
    "components/MarkdownBody.tsx",
  ];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const source = readFileSync(file, "utf8");
    const literals = [...source.matchAll(/color:\s*["'](#[0-9a-fA-F]{3,8}|rgba?\([^)]*\))["']/g)];
    assert.deepEqual(literals, [], `${file} paints with a literal; the palette's tokens are the way`);
  }
});

test("the light editor is the light palette: the `Edit` tab paints what the `Source` tab paints", () => {
  // Ayu Monokai is a dark theme, so the vendored file answers only the dark page.
  // The `Source` panel, the preview and a fenced block are light because they paint
  // `var(--code-…)`; the `Edit` panel is painted from a generated theme, so a light
  // page with a dark editor card was the one surface in the app that did not follow
  // the app's theme — and the surface the reader looks at longest. The light theme
  // is therefore generated from the stylesheet's own light block, in the same run.
  const from = MONACO_THEME.indexOf("export const ayuMonokaiLightMonacoColors");
  const to = MONACO_THEME.indexOf("export const ayuMonokaiCssBlock");
  assert.ok(from > 0 && to > from, "the generated file ships the light theme beside the dark one");
  const lightSection = MONACO_THEME.slice(from, to);
  const lightColors = JSON.parse(/ayuMonokaiLightMonacoColors = (\{[\s\S]*?\n\}) as const;/.exec(MONACO_THEME)[1]);
  const lightRules = JSON.parse(/ayuMonokaiLightMonacoRules: EditorTokenRule\[\] = (\[[\s\S]*?\n\]);/.exec(MONACO_THEME)[1]);
  const darkRules = JSON.parse(/ayuMonokaiMonacoRules: EditorTokenRule\[\] = (\[[\s\S]*?\n\]);/.exec(MONACO_THEME)[1]);

  assert.ok(lightRules.length >= 40, `the light theme paints the token set, not a handful of roles (${lightRules.length})`);
  assert.deepEqual(lightRules.map((rule) => rule.token), darkRules.map((rule) => rule.token),
    "every scope the dark theme paints has a light ink: a file cannot be coloured on one page and flat on the other");

  // The paper's own inks, read out of the stylesheet's light block.
  const paperInks = new Set([...LIGHT.matchAll(/--[a-z0-9-]+\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)].map((m) => m[1].toLowerCase()));
  for (const rule of lightRules) {
    assert.match(rule.foreground, /^#[0-9a-f]{6}$/,
      `the light rule \`${rule.token}\` is a flat colour: Monaco writes a token rule into a class, where a translucent ink is a second, unmixed colour`);
    assert.ok(paperInks.has(rule.foreground.toLowerCase()),
      `the light editor paints \`${rule.token}\` in ${rule.foreground}, which the light palette does not declare — the \`Source\` panel has no such ink`);
  }

  // The surface pairs, the equality the dark theme is already held to.
  for (const [monacoColor, token] of [
    ["editor.background", "--editor-bg"],
    ["editor.foreground", "--editor-fg"],
    ["editor.lineHighlightBackground", "--editor-current-line"],
    ["editorCursor.foreground", "--editor-cursor"],
    ["editorLineNumber.foreground", "--editor-line-number"],
  ]) {
    const fromCss = (LIGHT.match(new RegExp(`${token}:\\s*([^;]+);`)) ?? [])[1]?.trim();
    assert.ok(fromCss, `${token} is declared for a light page`);
    assert.equal(comparableColor(lightColors[monacoColor]), comparableColor(fromCss),
      `${monacoColor} on paper is the panel's ${token}`);
  }

  // The whole light table is in the notation Monaco reads. This is the red-fallback
  // class pinned at its source: one `rgba(...)` left in the table is a red surface
  // somewhere on the page (the diff wash, the find card's rail, a line number).
  const rawWashes = Object.entries(lightColors).filter(([, value]) => /rgba?\s*\(/.test(String(value)));
  assert.deepEqual(rawWashes, [], "every light theme colour is hex, hex+alpha — never an rgba() Monaco cannot parse");

  // And no dark hue survives the move.
  const darkInks = [
    "#0b0e14", "#131721", "#1c212e", "#161c28", "#bfbdb6", "#aad94c", "#ff8f40", "#b3ae9c",
    "#ffb454", "#59c2ff", "#f07178", "#d2a6ff", "#646f73", "#98e6c2", "#72a0e0", "#f04747",
    "#95e6cb", "#e6b450", "#6c7380", "#409fff", "#7fd962", "#f26d78", "#73b8ff",
  ];
  for (const ink of darkInks) {
    assert.ok(!lightSection.toLowerCase().includes(ink), `the light theme carries ${ink}, a dark palette's hue`);
  }

  // The generator reads the stylesheet, so the light theme cannot drift from it.
  assert.match(GENERATOR, /readPaletteBlock\(":root"\)/, "the light theme is generated from the light block");
  assert.match(GENERATOR, /LIGHT_ROLE_BY_DARK_HEX/, "and a dark hue with no light token stops the build");
});

test("the Edit panel wears the app's theme, and a theme change repaints it in place", () => {
  const editor = readFileSync("components/CodeEditor.tsx", "utf8");
  assert.match(editor, /export const EDITOR_THEME_LIGHT = "ayu-monokai-light";/, "the light palette is registered under its own id");
  assert.match(editor, /defineTheme\(EDITOR_THEME_LIGHT, \{\s*\n\s*base: "vs",/,
    "its base is Monaco's light theme, so the keys the palette does not name are light defaults, never the dark ones");
  assert.match(editor, /const \{ theme: appTheme \} = useTheme\(\);/, "the app's theme is the answer");
  assert.match(editor, /const editorThemeId = editorThemeIdFor\(appTheme\);/);
  assert.match(editor, /theme: editorThemeIdRef\.current,/, "a new editor is created in the app's palette, read at the moment it is built (the load is async, and a theme switch during it must not be painted over)");
  assert.match(editor, /monaco\.editor\.setTheme\(editorThemeId\);/,
    "and switching the app's theme repaints the editor that is open — not a rebuild, which would drop the cursor, the selection and the undo stack");
  assert.doesNotMatch(editor, /theme: EDITOR_THEME,/, "the editor is never pinned to the dark palette");
});

test("the completion card is a lifted plate, and the row the reader chose is periwinkle", () => {
  // The word list is the one popup the editor raises over a document, and the request
  // names three values: the card `#fcfcfd`, its hairline `#f0f0f1`, the chosen row
  // `#ccd6f8`. Each can live in more than one place, so each is pinned in all of them.
  // The card: Monaco paints it from its theme (`.monaco-editor .suggest-widget,
  // .monaco-editor .suggest-details { background-color:
  // var(--vscode-editorSuggestWidget-background); border-color: …-border }` in
  // `media/suggest.css`), the page paints the same two properties from the tokens, and
  // the generator builds the theme from those tokens. Agreeing in one place and
  // drifting in another is the failure, and which sheet wins is decided by the order
  // Monaco appends its own sheet to `document.head` — invisible to a test that reads
  // one of the three. The row: Monaco writes it as a literal into the stylesheet it
  // generates for a list at runtime (`listWidget.js`), so the theme's row keys are its
  // only painter, and four of them can be on screen at once.
  const lightColors = JSON.parse(/ayuMonokaiLightMonacoColors = (\{[\s\S]*?\n\}) as const;/.exec(MONACO_THEME)[1]);
  const darkColors = JSON.parse(/ayuMonokaiMonacoColors = (\{[\s\S]*?\n\}) as const;/.exec(MONACO_THEME)[1]);
  const tokenOf = (block, token) => (block.match(new RegExp(`${token}:\\s*([^;]+);`)) ?? [])[1]?.trim();

  for (const [token, value] of [["--editor-suggest-plate", "#fcfcfd"], ["--editor-suggest-border", "#f0f0f1"]]) {
    assert.equal(tokenOf(LIGHT, token)?.toLowerCase(), value, `${token} is ${value} on a light page`);
  }
  for (const [monacoColor, token] of [
    ["editorSuggestWidget.background", "--editor-suggest-plate"],
    ["editorSuggestWidget.border", "--editor-suggest-border"],
  ]) {
    assert.equal(String(lightColors[monacoColor]).toLowerCase(), tokenOf(LIGHT, token).toLowerCase(),
      `the completion card Monaco paints on paper is the palette's ${token}, not its card surface (${monacoColor})`);
  }

  // The sheet paints the tokens, so a token is not a value nobody reads: the card and
  // the documentation card beside it are one plate.
  assert.match(CSS, /body \.monaco-editor \.suggest-widget,\s*\nbody \.monaco-editor \.suggest-details \{\s*\n\s*background-color: var\(--editor-suggest-plate\);\s*\n\s*border-color: var\(--editor-suggest-border\);/,
    "the completion card is painted from the palette's plate, and `body` is the term that answers Monaco's later sheet on specificity, not `!important`");

  // The chosen row, in the platform's periwinkle — and in all four keys that can paint
  // it, because the plate must not change colour as focus moves between the editor and
  // the list.
  for (const monacoColor of [
    "editorSuggestWidget.selectedBackground",
    "list.activeSelectionBackground",
    "list.inactiveSelectionBackground",
    "list.focusBackground",
  ]) {
    assert.equal(String(lightColors[monacoColor]).toLowerCase(), "#ccd6f8",
      `a chosen row on paper is the periwinkle band (${monacoColor})`);
  }

  // The dark page keeps Ayu Monokai's own card, spelled as the same two roles, so the
  // pair is declared in both themes and the sheet's rule changes nothing at night.
  for (const [monacoColor, token] of [
    ["editorSuggestWidget.background", "--editor-suggest-plate"],
    ["editorSuggestWidget.border", "--editor-suggest-border"],
  ]) {
    const fromCss = tokenOf(DARK, token);
    assert.ok(fromCss, `${token} is declared for a dark page`);
    assert.equal(String(darkColors[monacoColor]).toLowerCase(), fromCss.toLowerCase(),
      `${monacoColor} on a dark page is the panel's ${token}: one value paints the card in both themes`);
  }
});

test("the plate the cursor raises is one role, and a bracket pair paints it", () => {
  // A caret next to `(`, `)`, `{`, `}`, a word, or a selection's other copies raises the
  // same piece of news — "this is the thing your cursor is talking about" — and the
  // request has been the same ink every time: the platform's periwinkle. That ink is
  // therefore one role, `--editor-highlight-plate`, and the plate the reader *chose*
  // (a completion row) is its one-step-stronger sibling, `--editor-plate-selected`.
  // Four Monaco keys and one sheet rule read the two, and each is pinned here: the
  // failure this guards is a fifth key, or a rule, naming the same plate in its own
  // literal so that clicking the bracket and clicking the word stop matching.
  const lightColors = JSON.parse(/ayuMonokaiLightMonacoColors = (\{[\s\S]*?\n\}) as const;/.exec(MONACO_THEME)[1]);
  const tokenOf = (block, token) => (block.match(new RegExp(`${token}:\\s*([^;]+);`)) ?? [])[1]?.trim();

  assert.equal(tokenOf(LIGHT, "--editor-highlight-plate")?.toLowerCase(), "#e1e6f8",
    "the plate the cursor raises is the periwinkle flattened on the page, on paper");
  for (const monacoColor of [
    "editorBracketMatch.background",
    "editor.wordHighlightBackground",
    "editor.selectionHighlightBackground",
  ]) {
    assert.equal(String(lightColors[monacoColor]).toLowerCase(), "#e1e6f8",
      `${monacoColor} is the palette's plate — the cursor raises one plate, not three`);
  }

  // The sheet paints the plate on the matched bracket, in the same way it paints the
  // completion card: `body` answers Monaco's later sheet on specificity, no `!important`.
  assert.match(CSS, /body \.monaco-editor \.bracket-match \{\s*\n\s*background-color: var\(--editor-highlight-plate\);/,
    "the bracket plate the page paints is the palette's role, so `Edit` and `Source` cannot drift");

  // The chosen row is one step above the plate the cursor raised, in every key that can
  // paint it, and both themes declare the pair so a dark page has the same roles.
  const plate = tokenOf(LIGHT, "--editor-plate-selected")?.toLowerCase();
  assert.equal(plate, "#ccd6f8", "the plate the reader chose is the periwinkle band on paper");
  for (const monacoColor of [
    "editorSuggestWidget.selectedBackground",
    "list.activeSelectionBackground",
    "list.inactiveSelectionBackground",
    "list.focusBackground",
  ]) {
    assert.equal(String(lightColors[monacoColor]).toLowerCase(), plate,
      `${monacoColor} is the palette's --editor-plate-selected: the generator reads the role, because a row's plate is a literal in Monaco's runtime stylesheet`);
  }
  for (const token of ["--editor-highlight-plate", "--editor-plate-selected"]) {
    assert.ok(tokenOf(DARK, token), `${token} is declared for a dark page too`);
  }
});
