# Editor theme: one Ayu Monokai palette across the file surfaces

The file panel and the chat show the same document in five ways — the Markdown
preview, the Markdown source, a fenced code block, a source read view and the
Monaco editor. They are themed by one palette in one place, and the point of the
arrangement is that a re-tokening pass moves all five together.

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
guide colours. Two things the generator handles that a hand-written theme
misses:

- Monaco's theme colours lose alpha, so the comment tone (`#ACB6BF8C` over the
  editor page) is handed over as the blended opaque `#646F73`;
- Monaco's defaults for bracket pairs and indentation guides are its own
  gold/magenta/blue, so both are set to palette colours explicitly.

The gutter's ink is set in CSS as well (`.monaco-editor .line-numbers`): the
generated theme alone does not win that element.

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

## Light theme

Ayu Monokai is a dark theme; the light palette is derived on the same roles
(paper, ink, and the accents darkened for the light surface). Roles that have no
light equivalent keep their names, so nothing in the app branches on the theme.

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
  paints.
- `node e2e/ayu-theme.mjs` (in `npm run test:e2e`) — the picture. It bundles
  `e2e/ayu-theme.fixture.jsx` (esbuild) with the real app stylesheets, mounts the
  real `FileViewer` in preview / source / Monaco modes for Markdown, TypeScript,
  JSON, CSS and HTML, measures the ink a browser paints, and writes screenshots
  and a report to `test-results/e2e-theme/`.
- `node --experimental-strip-types --test lib/editor/markdown-headings.test.mjs` —
  the ladder's reader: six ATX levels, the setext one, a fence's `#` left out, a
  fence reopened after a `#` inside it.
- `node e2e/markdown-editor-ink.mjs` (in `npm run test:e2e`) — the real `FileViewer`
  in the `Edit` view with real Monaco: the six heading levels painted in the six
  palette inks, the fence's `#` not among them, an inline code span in the code
  green, the outline's six rows in the same six inks. A flattening pass (one ink
  everywhere) must show one colour, so the check is known to see the ladder.

```
app/native-theme.css                      palette blocks + .markdown-body + the file panel's scope
lib/code-theme.ts                         calmCodeTheme, markdownCodeTheme
lib/editor/ayu-monokai.ts                 generated Monaco theme
scripts/build-ayu-monokai.mjs             the generator
vendor/ayu-monokai/Ayu Monokai-color-theme.json  the vendored theme (license: public/THIRD_PARTY_NOTICES.txt)
components/FileViewer.tsx                 CodeReadView picks the Markdown sheet; the diff rows paint by class
components/MermaidBlock.tsx               CodeBlock, the fenced block in chat and the preview
components/CodeEditor.tsx                the Edit view's heading decorations
lib/editor/markdown-headings.ts           the heading levels, read from the text
lib/ayu-palette.test.mjs                  the palette as a system
lib/editor/markdown-headings.test.mjs     the ladder's reader
e2e/markdown-editor-ink.mjs / .fixture.jsx  the ladder and inline code, painted
e2e/ayu-theme.mjs / e2e/ayu-theme.fixture.jsx  the palette as a picture
```
