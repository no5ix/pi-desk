import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The checkout may use CRLF (Windows); normalize so the multiline
// assertions below match regardless of line endings.
const source = (await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const inputSource = (await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const nativeThemeCss = (await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("keeps the message scrollbar track so the column cannot move with content", () => {
  assert.match(
    source,
    /className="chat-scroll-container min-w-0 flex-1 overflow-x-hidden overflow-y-scroll pt-4"/,
    "the message scrollport must always show its track, whether or not the session overflows yet",
  );
  // The thumb is the app's overlay scrollbar (`hooks/useOverlayScrollbar.ts`,
  // `.chat-scroll-container` in the sheet's shared `:is()` group), not a second appearance:
  // no bar at rest, the thumb while the reader scrolls, faded on the file list's beat.
  assert.doesNotMatch(source, /scrollbar-subtle|useScrollbarVisibility/,
    "the conversation reuses the file list's scrollbar, not upstream's scrollbar-subtle");
  // WebKit (the macOS desktop shell) does not reliably honour scrollbar-gutter,
  // so relying on it let the column jump sideways as a session loaded.
  assert.doesNotMatch(source, /\[scrollbar-gutter:stable\]/, "do not depend on scrollbar-gutter");
  assert.match(
    source,
    /paddingLeft: scrollbarGutter > 0 \? scrollbarGutter : undefined,/,
    "the scrollport mirrors its track on the left so the column centres on the full width",
  );
});

test("puts the composer column on the message column's axis", () => {
  const probe = source.slice(source.indexOf("ref={scrollbarGutterProbeRef}"));
  const probeTag = probe.slice(0, probe.indexOf("/>"));

  assert.match(probeTag, /aria-hidden="true"/, "the probe is decoration, not content");
  assert.match(probeTag, /pointer-events-none/);
  assert.match(probeTag, /opacity-0/, "the probe must never be visible");
  assert.match(probeTag, /overflow-y-scroll/, "the probe must force a track like the message list");

  assert.match(source, /const next = Math\.max\(0, probe\.offsetWidth - probe\.clientWidth\);/);
  assert.match(source, /setScrollbarGutter\(\(previous\) => \(previous === next \? previous : next\)\);/);
  assert.match(source, /new ResizeObserver\(measure\)/);
  assert.match(source, /window\.addEventListener\("resize", measure\)/);

  assert.match(
    source,
    /\.\.\.\(scrollbarGutter > 0 \? \{ paddingInline: scrollbarGutter \} : \{\}\)/,
    "the composer must be inset on both sides exactly like the message column",
  );
  assert.match(
    source,
    /right: isMobile \? 0 : CHAT_MINIMAP_WIDTH,\n              display: "flex",\n              justifyContent: "center",/,
    "the scroll-to-latest control must stay centred on the same column",
  );
});

test("the new-session screen has no header row above the composer", () => {
  // The fork dropped the icon + PRODUCT_NAME branding row and then the update
  // chip too, so nothing sits between the empty state and the composer.
  assert.doesNotMatch(source, /NewSessionUpdateLink/, "the update chip above the composer was removed");
  assert.doesNotMatch(source, /apple-touch-icon|PRODUCT_NAME/, "the product branding must not come back above the composer");
  assert.doesNotMatch(source, /\/api\/app-update/, "ChatWindow no longer checks for updates");
});

test("composer and message columns share one padding and one max width", () => {
  // The column's inset is the composer bands' token, with 16px as its fallback. A literal number
  // here is a second copy of one measurement: the cards docked above the composer (Task Progress,
  // the running turn's "Edited files") take `--composer-band-inline-padding`, a finished turn's
  // "Edited files" card takes this column padding, and the pair drifting is what put the finished
  // card a band's width wider than the Task Progress card under it while the running card, living
  // inside the inset band, stayed aligned.
  const columnPaddingMatch = /const CHAT_COLUMN_PADDING = "var\(--composer-band-inline-padding, (\d+)px\)";/.exec(source);
  assert.ok(columnPaddingMatch, "CHAT_COLUMN_PADDING must name the composer bands' inset token");
  const columnPadding = Number(columnPaddingMatch[1]);
  assert.ok(Number.isFinite(columnPadding), "the token must carry a pixel fallback");

  // The dock's fieldset insets the column; the editing row's composer (placement="inline",
  // "Edit from here") takes no gutter because the row owns the width and the side.
  // The composer's shell insets the column by the band token. A literal 16px here is a third copy of
  // one measurement (column, bands, composer), and the copy that drifts is the composer's card sitting
  // a band's width outside the conversation.
  const composerRule = /padding: compact \|\| inlinePlacement \? 0 : "0 var\(--composer-band-inline-padding, (\d+)px\) 8px"/.exec(inputSource);
  assert.ok(composerRule, "the composer's shell must inset the column by the composer band token");
  const composerPadding = Number(composerRule[1]);
  // The extension widgets' band no longer carries an inline gutter: the band class owns it, from
  // the same token the column names. Read the rule, not a literal — the inline padding this
  // assertion used to scrape out of ChatWindow.tsx is gone, and its absence is the point.
  const bandOpen = nativeThemeCss.indexOf(".chat-task-tracker-band {");
  const widgetRule = nativeThemeCss.slice(bandOpen, nativeThemeCss.indexOf("\n}", bandOpen));
  const widgetPadding = Number(/padding-inline: var\(--composer-band-inline-padding, (\d+)px\);/.exec(widgetRule)?.[1]);

  assert.equal(composerPadding, columnPadding, "the composer fieldset must inset the column like the message list");
  assert.equal(widgetPadding, columnPadding, "extension widgets must sit on the column axis");

  const maxWidth = "var(--chat-content-max-width, 820px)";
  assert.equal(
    source.split(maxWidth).length - 1,
    2,
    "message list and extension widgets share the appearance width",
  );
  assert.equal(inputSource.split(maxWidth).length - 1, 1, "the composer shares the appearance width");
});

test("the transcript column and the cards docked above the composer are one inset, named once", () => {
  // "When the session is completed, the edited files panel is a little to the right; while the
  // session is running it is normal." The two copies of the card sit on different containers: the
  // running turn's card is inside `.chat-live-files`, a band inset by
  // `--composer-band-inline-padding`; a finished turn's card is a row of the transcript, inset by
  // the chat column's padding. They are one column — and line up with the Task Progress card under
  // them — only while those are the same number, so the column names the band token and never a
  // literal of its own.
  assert.match(
    source,
    /const CHAT_COLUMN_PADDING = "var\(--composer-band-inline-padding, 16px\)";/,
    "the transcript column's side inset must be the composer bands' token, not a second number",
  );
  assert.doesNotMatch(
    source,
    /padding: `0 \$\{CHAT_COLUMN_PADDING\}px`/,
    "the token is already a length; appending px makes the padding invalid and the column loses its inset",
  );
  assert.match(nativeThemeCss, /^\s*--composer-band-inline-padding: 16px;$/m, "the token the column falls back to is 16px");
  assert.match(
    nativeThemeCss,
    /\.chat-task-tracker-band \{\n\s*padding-inline: var\(--composer-band-inline-padding, 16px\);/,
    "the Task Progress band is the axis the finished card has to land on",
  );
  assert.match(
    nativeThemeCss,
    /\.chat-live-files \{\n\s*width: 100%;\n\s*padding: 0 var\(--composer-band-inline-padding, 16px\);/,
    "the running card's band reads the same token, so both states of the card are one column",
  );
  // The cap is the other half of the axis: the Task Progress panel is capped by the column's own
  // max width, never by a number of its own.
  const trackerOpen = nativeThemeCss.indexOf(".task-progress-panel {");
  const trackerBlock = nativeThemeCss.slice(trackerOpen, nativeThemeCss.indexOf("\n}", trackerOpen));
  assert.match(trackerBlock, /max-width: var\(--chat-content-max-width, 820px\);/, "the card's cap is the column's cap");
  // And the card insets nothing of its own: an inset written on the card moves the finished turn's
  // copy off the axis the running turn's copy already stands on.
  const cardOpen = nativeThemeCss.indexOf("\n.turn-files-card {");
  const cardBlock = nativeThemeCss.slice(cardOpen, nativeThemeCss.indexOf("\n}", cardOpen));
  assert.ok(cardBlock.includes("width: 100%"), "the card fills its container");
  assert.doesNotMatch(
    cardBlock,
    /margin-inline|margin-left|margin-right|padding-inline|padding-left|padding-right|max-width/,
    "the turn's files card carries no side inset of its own: it stands on its container's axis",
  );
});

test("the gutter probe measures the conversation's own scrollbar, not the engine's default", () => {
  // "The chat content is centred a little to the right." The centred transcript column is padded
  // on the left by the width the scrollport's bar takes, read from a zero-content twin; the cards
  // docked above the composer are padded by the same number on both edges. They share a centre
  // only while that number IS the conversation's bar. In app/native-theme.css the conversation's
  // bar is the overlay-scrollbar family — `scrollbar-width: thin`, and a 7px legacy bar on engines
  // without it — while a bare twin answers the engine default: 15px in a WebKit that takes 7px, 17px
  // in a Chromium that takes none. The column then sits half the difference right of the "Edited
  // files" card, the Task Progress card and the composer, on the desktop shell and on a phone.
  assert.match(
    source,
    /className="chat-gutter-probe pointer-events-none absolute left-0 top-0 h-px w-24 overflow-y-scroll opacity-0"/,
    "the gutter probe must carry the class that gives it the conversation's scrollbar styling",
  );
  // Every rule that gives the conversation its bar must give it to the probe too. The
  // family is one `:is(...)` list, so the check is membership, not the list's exact shape:
  // the probe rides every one of these rules, and a later commit may add members after it
  // (it has: `.sidebar-project-context-menu-page`). Pinning the probe as the list's last
  // selector made this fail the day the family grew, which is a rule about punctuation, not
  // about the measurement.
  const tails = [
    "",
    ".is-scrolling",
    "::-webkit-scrollbar",
    "::-webkit-scrollbar-thumb",
    ".is-scrolling::-webkit-scrollbar-thumb",
    ".is-scrolling::-webkit-scrollbar-thumb:hover",
  ];
  for (const tail of tails) {
    let at = -1;
    let matched = 0;
    while ((at = nativeThemeCss.indexOf(".chat-scroll-container,", at + 1)) >= 0) {
      const listEnd = nativeThemeCss.indexOf(")", at);
      const ruleBody = nativeThemeCss.indexOf("{", at);
      if (listEnd < 0 || (ruleBody >= 0 && ruleBody < listEnd)) continue;
      if (!nativeThemeCss.slice(at, listEnd).includes(".chat-gutter-probe")) continue;
      if (nativeThemeCss.slice(listEnd + 1, ruleBody).trim() === tail) matched += 1;
    }
    assert.ok(matched > 0,
      `every rule that shapes the conversation's bar must shape the probe's bar (${tail || "the base state"})`);
  }
  // The thin bar is the declaration that makes the reserved width 0 in Chromium; a probe outside
  // the family never sees it.
  const familyOpen = nativeThemeCss.indexOf(":is(.file-tree-scroll");
  const familyRule = nativeThemeCss.slice(familyOpen, nativeThemeCss.indexOf("\n}", familyOpen));
  assert.match(familyRule, /scrollbar-width: thin;/, "the family's thin bar is what the probe has to measure");
  assert.match(familyRule, /scrollbar-color: transparent transparent;/);
});
