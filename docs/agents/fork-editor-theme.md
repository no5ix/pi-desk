# Editor theme: one palette system across the file surfaces

The file panel and the chat show the same document in five ways — the Markdown
preview, the Markdown source, a fenced code block, a source read view and the
Monaco editor. They are themed by one palette in one place, and the point of the
arrangement is that a re-tokening pass moves all five together. The palette has
two surfaces, the dark page and the paper page, and every surface picks between
them the way the rest of the app does: by the app's theme. The editor is not the
exception — `Edit` in a light theme paints what `Source` paints.

## Where each surface gets its colour

| surface | painted by | themed in |
| --- | --- | --- |
| Markdown preview | `components/MarkdownBody.tsx` → `.markdown-body` | `app/native-theme.css` |
| a fenced block in the preview and in chat | `CodeBlock` in `components/MermaidBlock.tsx` | `markdownCodeTheme` / `calmCodeTheme` in `lib/code-theme.ts` |
| source read view (and Markdown source) | `CodeReadView` in `components/FileViewer.tsx` | the same two Prism stylesheets |
| Monaco editing | `components/CodeEditor.tsx` | `lib/editor/ayu-monokai.ts`, generated |
| the app chrome around them | `app/native-theme.css` | the same role tokens |

The rule the whole arrangement rests on: **a component never paints a colour.**
Every syntax, Markdown and editor colour is a role token — `--code-keyword`,
`--md-link`, `--editor-current-line` — declared in the light and the dark
palette blocks of `app/native-theme.css`. `lib/code-theme.ts` hands
`react-syntax-highlighter` a stylesheet whose values are `var(--code-…)`, so the
inline styles it writes resolve against the same palette. A literal in a
component is a second source of truth, and `lib/ayu-palette.test.mjs` fails on
one.

## Markdown, the surface that carries the most meaning

Preview (`.markdown-body`, `app/native-theme.css`): headings are heading amber
with the section-opening rule under h1/h2; **bold** is keyword orange; *emphasis*
is the plain ink italic; a link is the type blue with its bare-URL text in the
comment tone; inline code is string green on the code surface; a blockquote is
the comment tone, italic, behind a keyword-orange rule on a faint plate; list
markers take heading amber (a nested list's rail takes the indent-guide tone, so
nesting is legible); a table's header row is heading amber over a bordered grid;
a checked task box is string green; a raw HTML block is the document ink, on
purpose — markup is structure, not syntax colour. The hierarchy is size, weight
and rules, never six heading hues.

A **fenced block** is one panel with a header strip: the body is `--code-surface` (the
recessed panel tone, re-pointed to the editor's page inside the file panel's scope) and the
header is `--md-code-header-bg`. In the dark theme that header is a **neutral grey plate**,
`#2b2b2d` over the #19191a body — the same grey the composer's card wears, so the boxes the
reader calls "the app's surfaces" agree. The two directions it tried before are the record:
a light wash above the body read as a lit strip, and a mix toward the palette's near-black
page read as black; the 2026-12 ask named the grey. On paper it stays the faint dark wash it
always was.

Source view (`markdownCodeTheme` in `lib/code-theme.ts`, chosen in `CodeReadView`
when the file is Markdown): Prism's Markdown grammar aliases a heading to
`title`/`heading`/`bold`/`important` and inline code to `keyword`, so a theme
that only spells code roles makes Markdown read like code. The Markdown sheet
maps Prism's Markdown keys — `title`, `bold`, `important`, `quote`, `url`,
`list`, `table` — to the preview's roles, so a heading, a link and a code span
are the same colour in the preview and in the source. `strike` is the palette's
deleted red because the preview strikes it.

Two `react-syntax-highlighter` facts the sheets depend on:

- the token **class names do not reach the DOM** (the library keeps the styles
  and drops the classes), so a browser test resolves a token's ink by finding the
  deepest span whose text is a known word;
- a nested span inherits its token's style only if the `token` key paints
  nothing. Giving `token` a colour flattens every nested token to one ink —
  keep `token: {}` colourless.

## Monaco

`lib/editor/ayu-monokai.ts` is **generated** from
`vendor/ayu-monokai/Ayu Monokai-color-theme.json` by
`scripts/build-ayu-monokai.mjs`; edit the script and re-run it, never the
output. It translates the theme's own scope table into Monaco's flat token
rules, re-points the syntax roles at the app's palette (`ROLE_OVERRIDES`), names
the editor surface (`EDITOR_SURFACE_OVERRIDES`) and sets the bracket-pair and
guide colours. The same run emits the **light** theme
(`ayuMonokaiLightMonacoRules`, `ayuMonokaiLightMonacoColors`): the vendored file
is a dark theme and answers only the dark page, so the light rules and the light
surface are read out of `app/native-theme.css`'s light block
(`readPaletteBlock(":root")`), and every dark rule is routed to the light token
for its role by the hue it carries (`LIGHT_ROLE_BY_DARK_HEX`). A dark hue with no
light token **stops the generator**, and a translucent paper ink is blended
opaque for a token rule, because Monaco writes a token rule into a class where
alpha would be a second, unmixed colour. Two things the generator handles that a
hand-written theme misses:

- Monaco's theme colours lose alpha, so the comment tone (`#ACB6BF8C` over the
  editor page) is handed over as the blended opaque `#646F73`;
- Monaco's defaults for bracket pairs and indentation guides are its own
  gold/magenta/blue, so both are set to palette colours explicitly.

The gutter's ink is set in CSS as well (`.monaco-editor .line-numbers`): the
generated theme alone does not win that element.

**The dark page is the app's neutral `#1e1e1e`** (asked 2026-12), not the vendored
theme's blue-black `#0b0e14`. One number paints the right panel's whole document:
the `Source` view, the Markdown `Preview`, the `Diff` editor and Monaco in `Edit`,
plus the file's header rows and the four mode tabs, because `--file-header-bg` is
`var(--editor-bg)` in **both** themes. When the page moves, every plate that sits
**on** it moves with it — on a night page a plate is a **lift**, so a plate left
darker than the page reads as a hole: the current line is `#262626`, the widget
card `#2b2b2d` with its `#3a3a3a` hairline, the chosen row `#333333`. The syntax
inks stay the theme's hues, which are chosen for a dark page. The panel's side
columns (`--file-list-bg`, `#131314`) stay a notch **under** the page, which is the
same shape paper takes (`#e8e8ea` under `#f4f4f7`), so the columns frame the
document in both themes.

The completion card is a declared pair for the same reason:
`--editor-suggest-plate` and `--editor-suggest-border`. On paper the card is
`#fcfcfd` with a `#f0f0f1` hairline — a card lying a hair **above** the editor's
own `#f4f4f7`, so the elevation separates it from the page and not a grey rule;
on night it is the palette's neutral grey `#2b2b2d` with its `#3a3a3a`, a step
above the `#1e1e1e` page and its `#262626` current line, because a plate on a
night page is a lift. Monaco paints the card
from its theme (`.monaco-editor .suggest-widget, .monaco-editor
.suggest-details { background-color: var(--vscode-editorSuggestWidget-background);
border-color: …-border }` in `media/suggest.css`), and the generator builds those
two keys from the same tokens, so the CSS rule that sits with the list's hover
rule is not a repaint — it is the palette's claim on the card. Its leading `body`
is what wins against Monaco's runtime sheet, which is appended to `document.head`
after this one: specificity `0,2,1` over Monaco's `0,2,0`, so no `!important` is
spent and a theme switch repaints the card. A `!important` there, or a value
written in only one of the two places, is the drift `lib/ayu-palette.test.mjs`
pins: it checks the pair in the token, in the generated theme of both themes, and
in the rule.

**The chosen row is a different mechanism and cannot follow that pattern.** The
band the reader is choosing is the platform's periwinkle `#ccd6f8`, and it is set
in the **theme** — `editorSuggestWidget.selectedBackground` plus
`list.activeSelectionBackground`, `list.inactiveSelectionBackground` and
`list.focusBackground`, all four, so the band does not change colour when focus
moves between the editor and the list. Monaco writes a row's plate as a **literal**
into the stylesheet it generates per list at runtime (`listWidget.js`:
`.monaco-list<list-idN>:focus .monaco-list-row.focused { background-color: … }`),
so a row has no painter but the theme value: no `var(--…)` is in play, and a
stylesheet override would need `!important` against nine generated classes. The
hover rule above is the one row style CSS does own, and it takes `!important` for
exactly that reason.

**The plate the cursor raises is one role: `--editor-highlight-plate`.** On paper it
is `#e1e6f8` — the platform's periwinkle flattened onto the editor's own `#f4f4f7`, an
opaque plate and not an alpha wash laid over a page that moves with the theme; at night
it is Ayu Monokai's `#409fff21`, spelled `var(--editor-selection-inactive)` so the two
cannot drift. One role answers the three Monaco keys that carry the same news —
`editorBracketMatch.background` (the pair the caret sits next to),
`editor.wordHighlightBackground` (the word the caret is on) and
`editor.selectionHighlightBackground` (the selection's other copies) — and the sheet's
`body .monaco-editor .bracket-match` rule paints the same token on the bracket, the
`body` term answering Monaco's later sheet exactly as the completion card's rule does.
The plate the reader **chose** is its one-step-stronger sibling,
`--editor-plate-selected` (`#ccd6f8` on paper, `#333333` at night, one step above
the card it sits in): the palette names it
and the generator reads it into the four list keys, because a row's plate is a literal
in Monaco's runtime stylesheet and cannot be a `var(--…)` there — which is why
`lib/ayu-palette.test.mjs` counts a role the generator reads as a painted role.

Regenerate after touching the script:
`node scripts/build-ayu-monokai.mjs`.

### The editor's box, and a read that has not answered

Monaco measures the box it is mounted in, and re-measures only when that box
changes. Two rules keep the editor from being handed a box that shows no file.

- **The box has a width.** Every column of the right panel is a measured quantity,
  and a measurement that has not happened is not a width. `app/native-theme.css`
  caps the Markdown outline at 45% of the document's row, and `AppShell.tsx`
  answers the narrow-panel test with `panelBodyWidth || rightPanelWidth` — the
  resizer's width exists at the first render, while the panel body's
  `ResizeObserver` can be a frame late (a dev-mode mount runs the callback ref's
  cleanup, which disconnects it). Left as `0`, the panel read as wide: the file tree
  kept its 300px column of a 538px panel, the outline's fixed 268px column took the
  remaining 240px, the document's column fell to nothing, and Monaco mounted 0 wide
  — every character on a line of its own, which reads as a file with no content in
  it, in an editor that never re-lays out because its box never changes size again.
  A dev server's first compile of a route keeps a file's read inside exactly that
  window, which is why `npm run dev` showed empty files and `npm start` did not.
  `e2e/editor-layout.mjs` measures the row, the outline's share, the document's
  column, the Monaco box, and the editor's own text: words that read as words.
- **A read in flight writes nothing.** While a file's first read is in flight the
  viewer's content is an empty placeholder, and `CodeEditor`'s `loading` prop says
  so. Copying that placeholder over a buffer is a blank editor for a file that has
  content — and by the buffer-diffing rule a blank that *dirty*: the tab wears an
  unsaved mark for text nobody typed, and Save would write an empty file over the
  real one. `components/code-editor-loading.test.mjs` pins it.

## The `Edit` panel and the `Source` view: the same file, the same colours

One file, two engines. `Source` is coloured by Prism (`refractor/all`, the language
named by `getLanguage` in `app/api/files/[...path]/route.ts`); `Edit` is coloured by
Monaco's Monarch tokenizer for the language `lib/editor/language.ts` names. Two
engines and two extension maps is exactly where "one file, two colours" begins, and
that is where it began:

- **Monaco ships no grammar for `json`, `diff`, `makefile`, `erlang`, `groovy` or
  `vim`** — the everyday files. They sat in `CodeEditor`'s
  `LANGUAGES_WITHOUT_TOKENIZER` and were drawn in the editor's default ink, so a
  `package.json` opened in `Edit` was one flat colour while the same file in
  `Source` showed keys, values, numbers and `true` in four hues.
- `lib/editor/app-grammars.ts` is the answer: Monarch grammars for those six,
  registered by `CodeEditor` when a file of that language opens and before the
  model is created. Their scopes are named for the palette's roles —
  `property.json` for a key, `string.json` for a value, `constant.language.json`
  for `true`, `inserted.diff` for an added patch line — and
  `scripts/build-ayu-monokai.mjs` **reads the grammars** and paints every scope
  they emit with the role the read view uses, so the hues are the `--code-*`
  tokens and not a second opinion. A scope the palette has no role for **stops the
  generator**: a grammar cannot add a construct that lands in the default ink.
  Run it as `node --experimental-strip-types scripts/build-ayu-monokai.mjs` (the
  grammars are a TypeScript module; the flag keeps the run quiet).
- A key and its value are told apart **in one rule**: a key is a quoted run with a
  colon after it, matched whole, and an **array action** gives the two capture
  groups their own scopes (`property` for the key, `delimiter` for the colon).
  That is the only shape Monarch allows. The obvious lookahead — is a `":"` ahead
  of this quote? — cannot be written: a `cases` guard named `"@name"` resolves to a
  **keyword list** tested against the matched text, and a RegExp there makes
  `setMonarchTokensProvider` throw. A grammar that throws is caught by
  `CodeEditor`'s loader, which un-marks the language and leaves the file in the
  default ink: the report is "the editor does not colour JSON", and only a browser
  that reads the painted canvas says so. `lib/editor/app-grammars.ts` carries the
  note; the e2e below is what catches the regression.
- `c` needs no grammar: `cpp.contribution` registers the `c` language under its own
  id, so the map names the module C asks for.
- The two extension maps are kept in step, because an id in neither grammar set is
  a flat file: `mk`, `hrl`, `gradle`, `kts`, `bat`/`cmd`, `proto`, `tf`/`hcl`,
  `mm`, `cfg`/`properties`, `astro`, `vimrc` are named on both sides.

What is left over, said plainly: `zig`, `nix`, `haskell`, `ocaml` and `latex` are
highlighted by the read view and have no grammar in Monaco at all, so the `Edit`
panel keeps them in the document's ink. `plaintext` is the only id allowed to carry
no grammar, and `components/code-editor-language-loading.test.mjs` is what stops
that list from growing by accident.

### The `Source` view colours a window, not the whole file

Prism's tokens are cheap (about 10 ms whatever the size); the elements
`react-syntax-highlighter` builds from them are not: 109 ms at 1000 lines, 195 ms
at 3000, 418 ms at 6000 — and that is before the browser builds a DOM that runs to
3 MB of markup. So a limit has to exist. The limit used to be 1000 lines, and past
it the pane coloured **nothing**, which is the whole of the report "the `Source`
panel has highlighting for some files and not for others": a 287-line test file is
bright, a 5946-line userscript of the same language is one flat colour, and the
reader concludes there is no highlighting at all.

`lib/source-highlight-window.ts` is the number and the reason. The pane colours the
first 4000 lines, keeps drawing the rest as the plain rows it already renders
cheaply — **numbered on from the line the colour stopped at**, so a selection, a
mention and a reveal still address the right line — and a strip between the two
says where colour stops, in the app's words (`files.sourceHighlightStops`). A view
that stops colouring in silence is read as a broken highlighter; the sentence is
one row and it is the difference between "long file" and "broken app".

The `Edit` panel has no such window: Monaco tokenizes lazily per viewport, so a
5946-line file is coloured as fast as a 287-line one. That asymmetry is why the two
panels can disagree about a huge file, and why both are measured.

## Light theme

Ayu Monokai is a dark theme; the light palette is derived on the same roles
(paper, ink, and the accents darkened for the light surface). Roles that have no
light equivalent keep their names, so nothing in the app branches on the theme.

The `Edit` panel is the one surface painted from a generated theme file instead
of `var(--…)`, and it was the last surface that stayed dark on a light page: one
file, one reader, and the panel that costs the most attention in a different mood
from the page around it — while its `Source` tab was already paper. So the light
theme is generated (see **Monaco**), and `components/CodeEditor.tsx` registers
**both** ids: `EDITOR_THEME` (`ayu-monokai`, base `vs-dark`) and
`EDITOR_THEME_LIGHT` (`ayu-monokai-light`, base `vs`, so the keys the palette
does not name are Monaco's light defaults and never its dark ones).
`editorThemeIdFor(appTheme)` answers from `hooks/useTheme`; a new editor is
created in that palette and a theme switch is `monaco.editor.setTheme` — the
theme service is global, so every open editor repaints, and it is never a
rebuild, which would drop the cursor, the selection, the scroll and the undo
stack. Every light token rule's ink is a value the light block declares, so
`Edit` and `Source` paint one palette on the same paper;
`lib/ayu-palette.test.mjs` holds it to that, down to "no dark hue survives the
move".

### The find card, and a wash that has to be hex+alpha

Monaco reads a theme colour through `Color.fromHex`, which knows `#rgb`,
`#rrggbb` and `#rrggbbaa` and nothing else. The paper palette names its
translucent plates in `rgba(...)`, and a raw `rgba(...)` in a theme's colour
table parses to nothing, so Monaco paints the surface in **its own red** —
measured in a page: the find card's 2px resize rail solid red beside the input
box, `--vscode-editorWidget-border` and both find-match plates `#ff0000`, the
indent guides red on a light page. So `scripts/build-ayu-monokai.mjs` converts
the **whole** light colour table on the way out (`rgbaToHexAlpha`, which handles
the multi-part `editorIndentGuide.background1` series too): a wash added to the
light block in the palette's own notation cannot reach the page as red. One raw
value left in that table is a red surface somewhere on the page.

The find card's plates are palette roles — `--editor-find-field-plate` (the two
fields, wells pressed into the card, on the card's own surface),
`--editor-find-plate-current` (`#acc0f8`, the hit the reader is on),
`--editor-find-plate-match` (`#c6d1f5`, every other hit) and
`--editor-find-rail` (the platform's blue, the card's 2px `editorWidget.resizeBorder`
sash). All four are declared in both theme blocks; the generator reads the light
block for the find keys, and the current hit's 2px border is its own plate ink,
so a hit is one rectangle and not a framed one. At night the same roles answer
Ayu Monokai's amber and blue washes and the rail keeps the widget's hairline.

The two fields are the one place in the editor where a sheet rule needs
`!important` for a reason that is not ordering: `InputBox.applyStyles()`
(`vs/base/browser/ui/inputbox/inputBox.js`) stamps `backgroundColor` and
`1px solid …` onto the element's `style` every time the theme is applied, and an
inline style outranks any sheet rule. The focus ring is a class
(`.find-widget .monaco-inputbox.synthetic-focus`) drawn from Monaco's sheet, so
the app's five-class selector answers it on specificity.

## Markdown in the `Edit` panel

The `Edit` panel shows the same document as `Source` and `Preview`, so the reading
aids must carry over. Two of them cannot come from token colours:

- **The heading ladder.** Monaco gives every markdown heading the same token
  (`keyword.md`), so a per-level colour has to be drawn from the text.
  `lib/editor/markdown-headings.ts` reads the levels off the model — ATX `#` to
  `######`, one setext level one — and skips fenced blocks, where a `#` is shell
  comment, not a heading. `components/CodeEditor.tsx` paints the lines with Monaco
  line decorations (`.editor-heading-1` … `.editor-heading-6`) and repaints on
  every content change.
- **Inline code.** In markdown, Monaco reports a `` `code` `` span in the `variable`
  scope, and the palette paints `variable` in the default ink (that is right for a
  program's variables). Markdown gets its own rules in the generator: `variable.md`
  takes `--code-code`'s green — the ink the Source panel's Prism sheet and the
  Preview give `code` — and `string.target.md` takes the link blue. A fenced block's
  body stays `string`, as it is in the other views.
- **The outline is the same ladder.** The six inks are `--heading-level-1` …
  `--heading-level-6`, declared in both theme blocks of `app/native-theme.css`, and
  the outline's rows (`.file-toc-row.is-level-N .file-toc-text`) and the editor's
  heading lines read them from the same place. A reader who follows an outline entry
  into the editor finds the same colour on the heading.

A browser check has one trap here: the app's Monaco build names token classes a hash
(`mtk16` today, not `variable.md`), so ink is selected by the painted text, never by a
token class that moves between builds.

## Checking it

- `node --test lib/ayu-palette.test.mjs` — the structure: role tokens declared
  in both themes and painted, no literals in the Prism stylesheet, the requested
  palette present verbatim, the Monaco theme generated and drawn from the
  vendored theme, the editor surface Monaco paints equal to the surface CSS
  paints, **the light theme equal to the light block** (the same token set, the
  surface pairs equal to `--editor-bg` / `--editor-fg` / `--editor-current-line`,
  every rule's ink a value the paper palette declares, no dark hue in the light
  section), and that the `Edit` panel wears the app's theme and repaints in place
  on a switch.
- `node e2e/ayu-theme.mjs` (in `npm run test:e2e`) — the picture. It bundles
  `e2e/ayu-theme.fixture.jsx` (esbuild) with the real app stylesheets, mounts the
  real `FileViewer` in preview / source / Monaco modes for Markdown, TypeScript,
  JSON, CSS and HTML, measures the ink a browser paints, and writes screenshots
  and a report to `test-results/e2e-theme/`. Three rows carry weight beyond the
  palette: the **`Edit` panel on a JSON file** (the key's rose, the value's green,
  the number's purple, selected by painted text and not by a token class), which is
  the only thing that reports a Monarch grammar Monaco refused to compile; the
  **comparison tab** (`?file=…&compare=…`), which reads the pair's caption, the
  added and removed plates in the Split layout, and the `+`/`-` ink of the rows in
  the Unified layout — the pane the second "Select for Compare" press is supposed
  to open; and the **`Source` view's colouring window** on a 4200-line file, which
  reads the coloured top, the strip naming the line the colour stops at, and the
  plain rows beginning at 4001.
- `node e2e/editor-suggest-plate.mjs` — the completion card, painted. A standalone
  harness (it builds its own Monaco bundle and serves its own page, so it is not in
  `npm run test:e2e`, and it drives the popup with a provider it registers itself —
  the worker word-completion path is the open blocker in `BLOCKERS.md`). It loads the
  app's sheets **before** Monaco's, the order the app produces, opens the list, and
  asserts the card's `backgroundColor`, its `borderTopColor` and the focused row's
  `backgroundColor` in both themes; then it moves `--editor-suggest-plate` and
  requires the widget to follow, which is the proof that the app's rule — and not
  Monaco's later sheet — is the painter, so the `body` term is load-bearing. Light
  measures `#fcfcfd` / `#f0f0f1` / `#ccd6f8`; dark is recorded, unchanged.
- `node --experimental-strip-types --test lib/editor/app-grammars.test.mjs` — the
  grammars' contract with the palette: every scope they emit has a rule in the
  generated theme, the JSON key/value/number/constant inks equal the dark
  `--code-*` tokens the read view paints, an added and a removed patch line equal
  `--code-inserted` and `--code-deleted`, and every extension the panel maps
  reaches a grammar. The scope walk follows the action shapes Monarch allows — a
  string, `{ token, next }`, `cases`, and the **array** that gives each capture
  group its own scope — in the test and in the generator alike, so a new construct
  has to be named in both before it can go unmentioned.
- `node --experimental-strip-types --test lib/source-highlight-window.test.mjs` —
  the window: the limit is inclusive, a file past it keeps the top coloured, the
  plain rows are numbered on, the strip's sentence is in the viewer, and the limit
  is not restated there.
- `node --test components/code-editor-language-loading.test.mjs` — every language
  id the panel can answer with has a grammar behind it (Monaco's, the map's, or an
  app grammar); one tokenizer module per language, and the whole set only as the
  fallback for an id nobody named.
- `node --experimental-strip-types --test lib/editor/markdown-headings.test.mjs` —
  the ladder's reader: six ATX levels, the setext one, a fence's `#` left out, a
  fence reopened after a `#` inside it.
- `node e2e/markdown-editor-ink.mjs` (in `npm run test:e2e`) — the real `FileViewer`
  in the `Edit` view with real Monaco: the six heading levels painted in the six
  palette inks, the fence's `#` not among them, an inline code span in the code
  green, the outline's six rows in the same six inks. The outline is the reader's
  switch and starts closed, so the check clicks `.file-viewer-toc-toggle` and waits
  for the rows — and asserts the click was possible, because a toggle that is gone
  is the ladder's other half unreachable. A flattening pass (one ink
  everywhere) must show one colour, so the check is known to see the ladder.

```
app/native-theme.css                      palette blocks + .markdown-body + the file panel's scope
lib/code-theme.ts                         calmCodeTheme, markdownCodeTheme
lib/editor/ayu-monokai.ts                 generated Monaco theme
lib/editor/app-grammars.ts                the languages Monaco has no tokenizer for
lib/editor/language.ts                    extension → the language the editor asks for
scripts/build-ayu-monokai.mjs             the generator
vendor/ayu-monokai/Ayu Monokai-color-theme.json  the vendored theme (license: public/THIRD_PARTY_NOTICES.txt)
components/FileViewer.tsx                 CodeReadView picks the Markdown sheet; the diff rows paint by class
components/MermaidBlock.tsx               CodeBlock, the fenced block in chat and the preview
components/CodeBlockIcons.tsx             the fence header's glyphs: wrap, the copy, the copy's check
components/CodeEditor.tsx                the Edit view's heading decorations
lib/editor/markdown-headings.ts           the heading levels, read from the text
lib/ayu-palette.test.mjs                  the palette as a system
lib/editor/app-grammars.test.mjs          the app's grammars and the palette
components/code-editor-language-loading.test.mjs  every language the editor colours
lib/editor/markdown-headings.test.mjs     the ladder's reader
e2e/markdown-editor-ink.mjs / .fixture.jsx  the ladder and inline code, painted
e2e/ayu-theme.mjs / e2e/ayu-theme.fixture.jsx  the palette as a picture
e2e/editor-suggest-plate.mjs / .fixture.mjs  the completion card and its chosen row, painted
e2e/code-header-icons.mjs / .fixture.jsx  the fence header's two glyphs and the copy's second
```
