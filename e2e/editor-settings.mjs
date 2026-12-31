import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * Settings › Editor, measured in a live Monaco.
 *
 * The acceptance criteria that a unit test cannot reach: a setting written the way
 * the page writes it changes what the editor *does*, every live editor follows at
 * once, an editor mounted later is born with the record, a keystroke runs the
 * command the user bound, and the record survives a reload. Each is measured from
 * the running editor — its options, its rendered geometry, its model, its selection.
 *
 * Two passes, and each is a check the other cannot do:
 *
 *  - **live**: the page starts on the app's defaults, then the record is written
 *    layer by layer. The editor's options, its rendered line height, its minimap
 *    and its wrapped lines follow. Remove the change subscription and this pass
 *    measures the app's defaults forever.
 *  - **seeded**: the record is in `localStorage` before the editor mounts, so this
 *    pass measures the create-time path (`editorOptionsOf` in the create call).
 *    Remove that and the pass measures 14 where 22 was asked.
 *
 * The precedence and indentation checks are the ones a single "apply the settings"
 * implementation cannot fake: a language layer has to beat Global, a files layer has
 * to beat the language layer, a layer that names the indentation keys has to win over
 * the file's detected indentation *and* write the model, while a Global `tabSize`
 * alone must leave the model to Monaco's detection.
 */
const out = "test-results/editor-settings";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".ttf": "base64", ".woff2": "base64", ".woff": "dataurl", ".svg": "dataurl" },
  logLevel: "warning",
  entryPoints: ["e2e/editor-settings.fixture.jsx"],
  outdir: out,
  entryNames: "fixture",
  chunkNames: "chunks/[name]-[hash]",
  assetNames: "assets/[name]-[hash]",
});

// Monaco's stylesheet: the rules that place the minimap and the view lines.
const monacoCss = await readFile(`${out}/fixture.css`, "utf8");
const appCss = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

const MIME = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
function serve() {
  const server = createServer(async (req, res) => {
    const wanted = req.url?.split("?")[0] ?? "";
    if (wanted.startsWith("/styles.css")) {
      res.setHeader("Content-Type", "text/css");
      res.end(appCss);
      return;
    }
    if (wanted.startsWith("/monaco.css")) {
      res.setHeader("Content-Type", "text/css");
      res.end(monacoCss);
      return;
    }
    if (wanted.startsWith("/") && !wanted.includes("..")) {
      try {
        const file = await readFile(`${out}${wanted}`);
        res.setHeader("Content-Type", MIME[wanted.slice(wanted.lastIndexOf("."))] ?? "text/javascript");
        res.end(file);
        return;
      } catch {
        // fall through to the page
      }
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/monaco.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const SETTINGS_KEY = "pi-web:editor-settings";
const KEYBINDINGS_KEY = "pi-web:editor-keybindings";

/** The record, written the way the page writes it, before the app's code runs. */
function seedScript(record) {
  const settings = JSON.stringify(record.settings);
  const keybindings = JSON.stringify(record.keybindings ?? {});
  return `window.localStorage.setItem(${JSON.stringify(SETTINGS_KEY)}, ${JSON.stringify(settings)});
window.localStorage.setItem(${JSON.stringify(KEYBINDINGS_KEY)}, ${JSON.stringify(keybindings)});`;
}

const server = await serve();
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();

const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };
const state = { live: {}, seeded: {} };

async function openPage(seed, userAgent) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 1000 }, ...(userAgent ? { userAgent } : {}) });
  // Two collectors, one gate: the page's own `window.onerror` list (the fixture's) and
  // Playwright's `pageerror` event, which also sees an exception that never reaches the
  // page's handler. Both feed `pageErrors`, and the check allows one known message.
  page.pageErrors = [];
  page.on("pageerror", (error) => {
    page.pageErrors.push({
      message: error.message,
      // The frames decide whether a bare "Event" is Monaco's known throw or this
      // feature's; the message alone cannot tell them apart.
      stack: (error.stack ?? "").split("\n").slice(0, 5).join("\n"),
      source: "playwright",
    });
  });
  if (seed) await page.addInitScript(seedScript(seed));
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".monaco-editor .view-lines", { timeout: 40000 });
  // Monaco settles its layout a frame after the font metrics arrive.
  await page.waitForTimeout(400);
  return page;
}
const readState = (page) => page.evaluate(() => window.piEditorState());
/**
 * The one page error this harness tolerates, and why: Monaco's `Emitter`
 * re-throws whatever reaches its `unexpectedErrorHandler`, and the editor's own
 * bookkeeping hands it a DOM `Event`, so a page that hosts Monaco reports
 * `Uncaught [object Event]`. Measured on the pre-task `CodeEditor` in the same
 * harness (the same Monaco line, with no Editor settings code loaded): it is the
 * editor's, not this feature's. Anything else is news, and the check says so.
 *
 * The two collectors describe the same throw in different words: the page's
 * `window.onerror` sees the string `Uncaught [object Event]`, Playwright hands over
 * an `Error` whose message is `Event` and whose stack is empty (the thrown value is not
 * an `Error`, so there is nothing to read). Playwright is kept because it also reports
 * an exception the page's own listener misses — measured on the pass that mounts a
 * second editor: **one** entry in the page's list, **two** from Playwright, all of them
 * this signature. The gate is therefore on the **message**, and repeats of the known
 * signature are not counted: the emitter throws per editor mount, and Chromium's two
 * reporting paths do not agree on how many they show. A message that is not this
 * signature, from either collector, is news and is printed.
 */
const PREEXISTING_PAGE_ERRORS = [/^Uncaught \[object Event\]$/, /^Event$/];
const newPageErrors = (errors) => errors.filter((entry) => !PREEXISTING_PAGE_ERRORS.some((pattern) => pattern.test(entry.message)));
const pageErrors = async (page) => [...(await page.evaluate(() => window.piPageErrors ?? [])), ...page.pageErrors];
const probe = (page) => page.evaluate(() => window.piEditorProbe());
const kbProbe = (page) => page.evaluate(() => window.piKeybindingProbe());
// Restated after the merge: an editor is born on its temporary model, whose URI is parsed from
// the path, and Monaco reports that path with the leading slashes kept (`//repo/src/widget.ts`)
// while the app's own scope names the file cleanly (`/repo/src/widget.ts`, see the probe's
// `scope.fileName`). It is the same file, so the driver matches the normalized path.
const byPath = (list, path) => list.find((entry) => (entry.path ?? "").replace(/^\/+/, "/") === path) ?? null;
const set = (page, kind, name, id, value) => page.evaluate(
  ([kind, name, id, value]) => window.piEditorSettings.set(kind, name, id, value),
  [kind, name, id, value],
);

// ---------------------------------------------------------------- live pass

// Monaco's own platform detection reads `navigator.userAgent`, and a headless
// Chromium on a Mac reports `Macintosh` — so `mod` (Monaco's `CtrlCmd`) becomes the
// Meta key there, and Chromium on Linux does not deliver a Meta chord. The live pass
// therefore runs on a Linux UA, where `mod` is Ctrl and the keystroke is real; a
// short second pass on the Mac UA measures the other mapping.
const LINUX_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

{
  const page = await openPage(null, LINUX_UA);
  const baseState = await readState(page);
  const ts = byPath(baseState, "/repo/src/widget.ts");
  check(Boolean(ts), "the live pass has the TypeScript editor");
  check(ts?.renderedFontSizePx === 14, `the app's own font size is what a fresh page measures, got ${ts?.renderedFontSizePx}`);
  check((ts?.minimapWidth ?? 0) === 0, `Pi Desk ships the minimap off, measured ${ts?.minimapWidth}px`);
  check((ts?.renderedLines ?? 0) === (ts?.bufferLines ?? 0),
    `with word wrap off the buffer's ${ts?.bufferLines} lines are ${ts?.renderedLines} rendered lines`);
  check((ts?.widestLinePx ?? 0) > 0, "the lines are laid out");
  const baselineLineHeight = ts?.lineHeightPx ?? 0;
  state.live.baseline = ts;

  // A Global font size, written as a row's control writes it.
  await set(page, "global", null, "editor.fontSize", 22);
  await page.waitForTimeout(250);
  const globalFont = byPath(await readState(page), "/repo/src/widget.ts");
  check(globalFont?.renderedFontSizePx === 22, `a Global font size reaches the live editor's ink, measured ${globalFont?.renderedFontSizePx}px`);
  check((globalFont?.lineHeightPx ?? 0) > baselineLineHeight,
    `and the rendered line height grows with it (${baselineLineHeight} → ${globalFont?.lineHeightPx})`);

  // A language layer beats it.
  await set(page, "language", "typescript", "editor.fontSize", 12);
  await page.waitForTimeout(250);
  const languageFont = byPath(await readState(page), "/repo/src/widget.ts");
  check(languageFont?.renderedFontSizePx === 12, `the language layer is above Global, got ${languageFont?.renderedFontSizePx}`);

  // A files layer beats the language layer.
  await set(page, "files", "*.ts", "editor.fontSize", 30);
  await page.waitForTimeout(250);
  const filesFont = byPath(await readState(page), "/repo/src/widget.ts");
  check(filesFont?.renderedFontSizePx === 30, `the files layer is above the language layer, got ${filesFont?.renderedFontSizePx}`);

  // An editor mounted after the change is born with the record — and reads its own
  // layers: a Markdown buffer takes the Global value, not the `*.ts` layer.
  await page.evaluate(() => window.piEditorSettings.mountSecondEditor());
  await page.waitForSelector(".monaco-editor:nth-of-type(1) .view-lines", { timeout: 20000 });
  await page.waitForTimeout(1200);
  const withSecond = await readState(page);
  const md = byPath(withSecond, "/repo/notes.md");
  check(Boolean(md), "the second editor mounted");
  check(md?.renderedFontSizePx === 22, `an editor mounted later is born with the record, and its own layers: got ${md?.renderedFontSizePx}`);
  check(byPath(withSecond, "/repo/src/widget.ts")?.renderedFontSizePx === 30, "the first editor keeps the layer that names it");

  // Every live editor follows a change to the layer that applies to it.
  await set(page, "global", null, "editor.fontSize", 18);
  await page.waitForTimeout(300);
  const afterGlobal = await readState(page);
  check(byPath(afterGlobal, "/repo/notes.md")?.renderedFontSizePx === 18, "a Global change reaches the editor mounted after the first write");
  check(byPath(afterGlobal, "/repo/src/widget.ts")?.renderedFontSizePx === 30, "and does not overrule the layer that named this file");

  // Word wrap, measured on the rendered lines.
  await set(page, "files", "*.ts", "editor.wordWrap", "on");
  await page.waitForTimeout(400);
  const wrapped = byPath(await readState(page), "/repo/src/widget.ts");
  check((wrapped?.widestLinePx ?? Infinity) <= (wrapped?.viewWidth ?? 0) + 2,
    `word wrap on stops a line at the editor's edge (${wrapped?.widestLinePx} ≤ ${wrapped?.viewWidth})`);
  check((wrapped?.renderedLines ?? 0) > (wrapped?.bufferLines ?? 0),
    `and the long line renders as several lines (${wrapped?.bufferLines} buffer lines → ${wrapped?.renderedLines} rendered)`);
  await set(page, "files", "*.ts", "editor.wordWrap", null);
  await page.waitForTimeout(400);
  const unwrapped = byPath(await readState(page), "/repo/src/widget.ts");
  check((unwrapped?.renderedLines ?? 0) === (unwrapped?.bufferLines ?? 0),
    `inheriting it back renders one line per buffer line again (${unwrapped?.renderedLines} of ${unwrapped?.bufferLines})`);

  // The minimap.
  await set(page, "files", "*.ts", "editor.minimap.enabled", true);
  await page.waitForTimeout(500);
  const withMinimap = byPath(await readState(page), "/repo/src/widget.ts");
  check((withMinimap?.minimapWidth ?? 0) > 0, `the minimap is rendered, measured ${withMinimap?.minimapWidth}px`);
  await set(page, "files", "*.ts", "editor.minimap.enabled", null);
  await page.waitForTimeout(400);
  const withoutMinimap = byPath(await readState(page), "/repo/src/widget.ts");
  check((withoutMinimap?.minimapWidth ?? 0) === 0, "and inheriting it takes the box away");

  // Indentation, the rule with the model in it. The fixture's text is tab-indented,
  // so detection puts the model on tabs whatever the settings say — that is the rule
  // VS Code documents and the ModelService implements (`model.detectIndentation(
  // insertSpaces, tabSize)` when detection is on).
  check(ts?.insertSpaces === false, `the file's own indentation owns the model at first (insertSpaces ${ts?.insertSpaces})`);

  // A Global setting is detection's *default*: the file keeps winning.
  await set(page, "global", null, "editor.tabSize", 5);
  await set(page, "global", null, "editor.insertSpaces", true);
  await page.waitForTimeout(350);
  const globalIndent = byPath(await readState(page), "/repo/src/widget.ts");
  check(globalIndent?.insertSpaces === false,
    `a Global spaces setting does not overwrite a tab-indented file (model insertSpaces ${globalIndent?.insertSpaces})`);

  // A language or files layer that names the indentation keys is the app's to write,
  // and it is *this file's* decision: the Markdown buffer's model must not move.
  await set(page, "files", "*.ts", "editor.tabSize", 8);
  await set(page, "files", "*.ts", "editor.insertSpaces", true);
  await page.waitForTimeout(350);
  const scopedTab = await readState(page);
  const scopedTs = byPath(scopedTab, "/repo/src/widget.ts");
  const scopedMd = byPath(scopedTab, "/repo/notes.md");
  const indentProbe = await probe(page);
  state.live.indentProbe = indentProbe;
  check(scopedTs?.tabSize === 8 && scopedTs?.insertSpaces === true,
    `a files layer that names the indentation keys writes this file's model (tabSize ${scopedTs?.tabSize}, insertSpaces ${scopedTs?.insertSpaces}); the app computed ${JSON.stringify(indentProbe.editors)}`);
  check(scopedMd && scopedMd.tabSize !== 8,
    `and stops at that file: the Markdown buffer's model is untouched (tabSize ${scopedMd?.tabSize})`);

  // Inheriting the layer back turns detection back on, and the file takes its
  // indentation back. Nothing but a real detectIndentation round trip shows this.
  await set(page, "files", "*.ts", "editor.tabSize", null);
  await set(page, "files", "*.ts", "editor.insertSpaces", null);
  await page.waitForTimeout(350);
  const released = byPath(await readState(page), "/repo/src/widget.ts");
  check(released?.insertSpaces === false,
    `inheriting the keys back hands the file its indentation again (insertSpaces ${released?.insertSpaces})`);

  // A keystroke runs the command the record binds. The words the resolver keyed the
  // user's rule by say what `mod` became on this platform — `ctrl` on Windows and
  // Linux, `meta` on a Mac — and that is the chord to press: `mod` is Monaco's
  // `CtrlCmd`, the platform's primary modifier, never a literal Ctrl.
  // `mod+alt+k` is a chord no browser takes: Ctrl+Shift+O is Chrome's bookmark
  // manager, and a keystroke the browser swallows measures nothing.
  const CHORD = "mod+alt+k";
  const number = await page.evaluate((chord) => window.piEditorSettings.keybindingNumber(chord), CHORD);
  check(number > 0, `the app's codec turns "${CHORD}" into a keybinding number (${number})`);
  await page.evaluate(([command, chord]) => window.piEditorSettings.setKeybinding(command, chord), ["editor.action.selectAll", CHORD]);
  await page.waitForTimeout(300);
  await page.bringToFront();
  const dispatch = await page.evaluate((n) => window.piKeybindingDispatch(n, "K"), number);
  state.live.dispatch = dispatch;
  const userRule = dispatch.candidates.find((item) => item.command === "editor.action.selectAll" && !item.isDefault);
  const words = (userRule?.chords?.[0] ?? "").split("+");
  check(userRule?.chords?.[0]?.includes("ctrl") && userRule?.chords?.[0]?.includes("alt") && userRule?.chords?.[0]?.endsWith("K"),
    `the record's "mod" becomes this platform's primary modifier in Monaco's resolver (${userRule?.chords?.[0] ?? "no rule"})`);
  check(userRule?.chords?.[0] === "ctrl+alt+K", `on this Linux page that is Ctrl, so the resolver keys the rule by ${userRule?.chords?.[0]}`);
  check(dispatch.directLanded === true, `the harness's own addKeybindingRules lands in this resolver (${JSON.stringify(dispatch.candidates.map((c) => c.key))})`);
  check(Boolean(userRule), `the user's chord is in Monaco's resolver, naming the command (${JSON.stringify(dispatch.candidates)})`);

  await page.evaluate(() => { window.piKeyLog.length = 0; });
  await page.click(".monaco-editor .view-lines");
  // A plain letter first: it types a "k" into the fixture's buffer, and it gives the
  // harness the browser's own key code for that key (see the fixture's dispatcher).
  await page.keyboard.press("k");
  await page.waitForTimeout(150);
  const primaryWord = words.find((word) => word === "ctrl" || word === "meta") ?? "ctrl";
  const dispatched = await page.evaluate((args) => window.piDispatchChord(args), { letter: "K", primary: primaryWord, extra: "alt" });
  state.live.dispatched = dispatched;
  const selected = byPath(await readState(page), "/repo/src/widget.ts");
  const keyEvents = await page.evaluate(() => window.piKeyLog);
  state.live.keyEvents = keyEvents;
  const keyProbe = await kbProbe(page);
  state.live.keyProbe = keyProbe;
  check(dispatched.handled === true, `Monaco's keybinding service takes the bound chord (${JSON.stringify(dispatched)})`);
  check(/\[1,1 -> 9,/.test(selected?.selection ?? ""), `and the command runs on the live editor: the whole buffer is selected (${selected?.selection})`);

  await page.evaluate(([command, chord]) => window.piEditorSettings.unbindKeybinding(command, chord), ["editor.action.selectAll", CHORD]);
  await page.waitForTimeout(300);
  const afterDispatch = await page.evaluate((n) => window.piKeybindingDispatch(n, "K"), number);
  state.live.afterDispatch = afterDispatch;
  check(afterDispatch.candidates.every((item) => item.command !== "editor.action.selectAll" || item.isDefault),
    `after the unbind the user's rule is gone from the resolver (${JSON.stringify(afterDispatch.candidates)})`);
  await page.click(".monaco-editor .view-lines");
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(200);
  const afterUnbindDispatch = await page.evaluate((args) => window.piDispatchChord(args), { letter: "K", primary: primaryWord, extra: "alt" });
  state.live.afterUnbindDispatch = afterUnbindDispatch;
  const afterUnbind = byPath(await readState(page), "/repo/src/widget.ts");
  check(afterUnbindDispatch.handled === false, `the unbound chord is no longer taken by the service (${JSON.stringify(afterUnbindDispatch)})`);
  check(!/\[1,1 -> 9,/.test(afterUnbind?.selection ?? ""), `and the whole buffer is not selected any more (${afterUnbind?.selection})`);

  // Persistence: a reload reads the same record.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".monaco-editor .view-lines", { timeout: 40000 });
  await page.waitForTimeout(600);
  const reloaded = byPath(await readState(page), "/repo/src/widget.ts");
  check(reloaded?.renderedFontSizePx === 30, `the record survives a reload, got ${reloaded?.renderedFontSizePx}`);
  check(reloaded?.insertSpaces === false, `and the indentation is detected the same way again, insertSpaces ${reloaded?.insertSpaces}`);
  state.live.reloaded = reloaded;
  const liveErrors = await pageErrors(page);
  state.livePageErrors = liveErrors;
  state.live.pageErrors = liveErrors;
  check(newPageErrors(liveErrors).length === 0, `the live page threw nothing new (${JSON.stringify(newPageErrors(liveErrors))})`);
  await page.screenshot({ path: `${out}/live.png`, clip: { x: 0, y: 0, width: 1100, height: 1000 } });
  await page.close();
}

// ------------------------------------------------------------- seeded pass

{
  const seed = {
    settings: {
      version: 1,
      global: { "editor.fontSize": 22, "editor.wordWrap": "on" },
      language: {},
      files: {},
    },
    keybindings: {},
  };
  const page = await openPage(seed);
  const seededState = byPath(await readState(page), "/repo/src/widget.ts");
  check(seededState?.renderedFontSizePx === 22, `an editor created on a record already in storage is born with it, measured ${seededState?.renderedFontSizePx}px`);
  check((seededState?.widestLinePx ?? Infinity) <= (seededState?.viewWidth ?? 0) + 2,
    `and born with the wrap too: its lines stop at the edge (${seededState?.widestLinePx} ≤ ${seededState?.viewWidth})`);
  state.seeded = seededState;
  const seededErrors = await pageErrors(page);
  state.seededPageErrors = seededErrors;
  check(newPageErrors(seededErrors).length === 0, `the seeded page threw nothing new (${JSON.stringify(newPageErrors(seededErrors))})`);
  await page.screenshot({ path: `${out}/seeded.png`, clip: { x: 0, y: 0, width: 1100, height: 1000 } });
  await page.close();
}

// --------------------------------------------------------------- mac platform pass

{
  // The same record on a Mac page: `mod` is the Command key. This is the mapping the
  // keyboard page's labels promise (⌘), measured in Monaco's own resolver.
  const page = await openPage(null, MAC_UA);
  await page.evaluate(([command, chord]) => window.piEditorSettings.setKeybinding(command, chord), ["editor.action.selectAll", "mod+alt+k"]);
  await page.waitForTimeout(300);
  const macNumber = await page.evaluate((chord) => window.piEditorSettings.keybindingNumber(chord), "mod+alt+k");
  const macDispatch = await page.evaluate((n) => window.piKeybindingDispatch(n, "K"), macNumber);
  state.mac = macDispatch;
  const macRule = macDispatch.candidates.find((item) => item.command === "editor.action.selectAll" && !item.isDefault);
  check(macRule?.chords?.[0] === "alt+meta+K", `on a Mac page the same record is the Command key (${macRule?.chords?.[0] ?? "no rule"})`);
  const macErrors = await pageErrors(page);
  state.macPageErrors = macErrors;
  check(newPageErrors(macErrors).length === 0, `the Mac page threw nothing new (${JSON.stringify(newPageErrors(macErrors))})`);
  await page.close();
}

await browser.close();
await server.close();

await writeFile(`${out}/report.json`, JSON.stringify(state, null, 1));

if (failures.length) throw new Error(`Settings › Editor is not reaching the live editor:\n  ${failures.join("\n  ")}`);
console.log("e2e/editor-settings.mjs: layers, precedence, word wrap, minimap, indentation, a bound chord and its unbind, and a reload — measured in Monaco");
