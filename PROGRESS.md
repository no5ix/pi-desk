# PROGRESS — the phone's panel control, and the editor that showed an empty file

Branch `wt/rightsidebaricon-emptyfile`, from `6d17757c`. The sections below are the
previous task on this checkout, kept as history.

## Measured before touching anything

The phone's control (Playwright, a session opened with an isolated `HOME`, 390x844
and 1280x900, `test-results/tmp/probe.mjs`):

- the toggle existed in the DOM at the topbar's corner, `getBoundingClientRect`
  on screen, `position: fixed`, `z-index: 120`;
- `document.elementFromPoint` at its centre returned `DIV.app-topbar
  app-topbar--panel-closed` — the topbar is `position: relative` at
  `--z-chrome` (measured `200`) with an opaque background, and paints above a
  control sitting inside its own 48px band;
- the topbar's reserved `padding-right: 52px` lane was empty at the same time.

The editor (same harness, dev server on an isolated port, the file's `type=read`
throttled by 1.2s, `test-results/tmp/probe-editor.mjs`). The chain of boxes from the
Monaco host upward, 1280x900, dev:

```
.code-editor-monaco        w=0
.file-editor-host          w=0
.file-viewer-content       w=0
.file-viewer-body          w=240   (the row: the document + the 268px outline)
.file-viewer-shell         w=240
  (the AppShell's panel child) w=240
.right-panel-body          w=538
.right-panel-container     w=538
```

`.view-lines` measured 7px wide and 1474px tall, its text one character per line
(`"#\n \nP\nr\no\nb\ne…"`), stable for 3 seconds. So the file's text was in the
buffer and the editor had no width: the panel's narrow-panel test (`fileTreeNarrow`)
was answered by `panelBodyWidth > 0 && …` with the width still at its initial `0` —
`panelBodyRef` is a callback ref, a dev-mode mount runs its cleanup (which
disconnects the `ResizeObserver`, and the observer never re-fires at the same size)
— so the file tree kept its 300px column of a 538px panel, the Markdown outline's
fixed 268px `flex: none` column took the remaining 240px, and the document got
nothing. A production build answers the file's read in milliseconds, which is the
whole of the `npm run dev` versus `npm start` difference.

## After the fix, same probes

- dev, throttled read, Edit pressed during the read: `marker=true` at the first
  sample, the text intact (`"# Probe notes\nline one\nPROBE_MARKER_for"`, len 84),
  the document's column 132px, the Monaco box 132px, no page errors, no unsaved mark
  on any tab (`test-results/tmp/ed-fixed-dev.log`).
- prod (`npm start` path through `scripts/start-server.mjs`): `ALL CHECKS PASSED`
  (`test-results/tmp/mob-prod3.log`).

## Verification

- `node_modules/.bin/tsc --noEmit` — clean.
- `npm run lint` — 46 problems (1 error, 45 warnings), all baseline: the error is
  `bin/worktree-port.js:3` (`require()` style, documented in `AGENTS.md`); the
  AppShell (`1098`, `2143`) and FileViewer (`1272`, `1506`) warnings sit on lines
  this task did not touch.
- `npm test` — 39 failures; the identical 39 names at `6d17757c`
  (`/tmp/base-test.log` from a stashed run, `/tmp/final-test.log` with the work):
  none new, none fixed.
- `E2E_SERVER_MODE=dev node e2e/run.mjs` — exit 0, at 1280 and 390, including the
  two checks this task added: `e2e/panel-collapse.mjs` (the toggle is in the bar, in
  flow, inside the bar's band, in its right corner, and a tap at its centre lands on
  the button) and `e2e/editor-layout.mjs` (the row, the outline's share, the
  document's column, the Monaco box, and the editor's text).

