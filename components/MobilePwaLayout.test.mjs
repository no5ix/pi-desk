import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const layoutSource = await readFile(new URL("../app/layout.tsx", import.meta.url), "utf8");
const settingsCssSource = await readFile(new URL("../app/settings.css", import.meta.url), "utf8");
const cssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const nativeThemeSource = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const appShellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const chatWindowSource = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const chatInputSource = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const viewportHookSource = await readFile(new URL("../hooks/useViewportHeight.ts", import.meta.url), "utf8");
const standaloneHookSource = await readFile(new URL("../hooks/useStandaloneSafeArea.ts", import.meta.url), "utf8");
const manifestSource = await readFile(new URL("../app/manifest.webmanifest/route.ts", import.meta.url), "utf8");
const mcpConfigSource = await readFile(new URL("./McpConfig.tsx", import.meta.url), "utf8");
const mcpSignInSource = await readFile(new URL("./McpSignIn.tsx", import.meta.url), "utf8");
const mcpAddSource = await readFile(new URL("./McpAddServer.tsx", import.meta.url), "utf8");

/** The declarations of the first `selector {` rule in a stylesheet. */
function cssRule(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} has a rule`);
  return css.slice(start, css.indexOf("}", start));
}

test("configures iOS standalone mode to use the full screen", () => {
  assert.match(layoutSource, /statusBarStyle: "black-translucent"/);
  assert.match(layoutSource, /viewportFit: "cover"/);
  assert.match(layoutSource, /interactiveWidget: "resizes-content"/);
  assert.match(cssSource, /@media \(display-mode: standalone\) \{[\s\S]*?--app-viewport-height: 100vh;/);
});

test("tracks the visual viewport while the software keyboard is open", () => {
  assert.match(appShellSource, /useViewportHeight\(\)/);
  assert.match(appShellSource, /paddingTop: "env\(safe-area-inset-top\)"/);
  assert.match(appShellSource, /paddingBottom: "env\(safe-area-inset-bottom\)"/);
  assert.match(appShellSource, /paddingLeft: "env\(safe-area-inset-left\)"/);
  assert.match(appShellSource, /paddingRight: "env\(safe-area-inset-right\)"/);
  // The bar is a floor, not a fixed height: its project row (project, branch,
  // clock, subagent counts) wraps to a second line when the width runs out, and
  // a fixed height would clip that line into the chat.
  assert.match(appShellSource, /minHeight: "calc\(36px \+ env\(safe-area-inset-top\)\)"/);
  assert.match(appShellSource, /className=\{`right-panel-tab-strip/);
  assert.match(nativeThemeSource, /\.right-panel-tab-strip \{[\s\S]*?height: 48px/);
  assert.match(appShellSource, /height: "var\(--app-viewport-height, 100dvh\)"/);
  // The desktop fork keeps the file-panel opener inside the padded shell
  // instead of positioning it against the viewport edge.
  assert.match(appShellSource, /paddingRight: "env\(safe-area-inset-right\)"/);
  assert.match(viewportHookSource, /window\.visualViewport/);
  assert.match(viewportHookSource, /window\.requestAnimationFrame\(update\)/);
  assert.match(viewportHookSource, /window\.addEventListener\("resize", scheduleUpdate\)/);
  assert.match(viewportHookSource, /window\.addEventListener\("focusout", scheduleUpdate\)/);
  assert.match(viewportHookSource, /--app-viewport-height/);
  assert.match(viewportHookSource, /window\.scrollTo\(0, 0\)/);
  assert.match(cssSource, /height: var\(--app-viewport-height, 100dvh\)/);
  assert.match(cssSource, /left: env\(safe-area-inset-left\)/);
  assert.match(chatWindowSource, /paddingBottom: "env\(safe-area-inset-bottom\)"/);
});

test("contains chat content and inputs within the mobile viewport", () => {
  assert.match(cssSource, /\.markdown-body \{[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;[\s\S]*?overflow-x: hidden;/);
  assert.match(cssSource, /\.markdown-code-block \{[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;/);
  assert.match(chatWindowSource, /overflow-x-hidden overflow-y-scroll/);
  assert.match(chatWindowSource, /maxHeight: "min\(760px, 100%\)"/);
  // The composer's text area is stretched by the card's column and keeps the height its
  // auto-grow logic computed (`flex: 1` in a column is a zero basis and clips it), so a
  // phone never gets a sideways-scrolling or clipped composer. No inline width: stretching
  // makes a margin an inset, where `width: 100%` plus a margin overflowed the card.
  assert.match(chatInputSource, /minWidth: 0,\s*background: "none",/);
  assert.doesNotMatch(chatInputSource, /style=\{\{[^}]*flex: "none"/, "no inline flex: the stylesheet owns the basis");
  assert.doesNotMatch(chatInputSource, /className="chat-input-textarea"[\s\S]{0,900}?width: "100%"/,
    "the text area takes no inline width");
});

test("prevents iOS focus zoom from widening the layout", () => {
  assert.match(cssSource, /@media \(max-width: 640px\)[\s\S]*?textarea,[\s\S]*?input,[\s\S]*?select \{\s*font-size: 16px !important;/);
});

test("keeps modal dialogs clear of the iOS status bar in standalone mode", () => {
  assert.match(settingsCssSource, /@supports \(-webkit-touch-callout: none\) \{[\s\S]*?@media \(display-mode: standalone\) \{/);
  assert.match(settingsCssSource, /padding-top: max\(59px, env\(safe-area-inset-top\)\);[\s\S]*?padding-right: max\(8px, env\(safe-area-inset-right\)\);[\s\S]*?padding-bottom: max\(24px, env\(safe-area-inset-bottom\)\);[\s\S]*?padding-left: max\(8px, env\(safe-area-inset-left\)\);/);
  assert.match(settingsCssSource, /@media \(display-mode: standalone\) and \(orientation: landscape\) \{[\s\S]*?padding-top: max\(8px, env\(safe-area-inset-top\)\);[\s\S]*?padding-right: max\(59px, env\(safe-area-inset-right\)\);[\s\S]*?padding-bottom: max\(8px, env\(safe-area-inset-bottom\)\);[\s\S]*?padding-left: max\(59px, env\(safe-area-inset-left\)\);/);
  assert.match(settingsCssSource, /\.settings-dialog-surface,[\s\S]*?\.config-panel-root\.is-modal > \.config-panel-surface \{[\s\S]*?max-width: 100%;[\s\S]*?max-height: 100%;/);
});

test("keeps the installed web app's chrome clear of the notch", () => {
  // In a browser tab the inline env() padding is the whole inset story. In the
  // home-screen app WebKit draws the status bar over the page and reports the
  // top inset as 0, and the fork's `.app-topbar { height: var(--app-topbar-h) !important }`
  // overrides AppShell's inline `calc(36px + env(safe-area-inset-top))`, so the
  // bar lands under the notch. Only the installed touch app gets the floor.
  assert.match(appShellSource, /useStandaloneSafeArea\(\)/);
  assert.match(standaloneHookSource, /export const STANDALONE_SAFE_AREA_ATTRIBUTE = "data-standalone-safe-area"/);
  assert.match(standaloneHookSource, /media\("\(display-mode: standalone\)"\)\.matches/);
  assert.match(standaloneHookSource, /\(navigator as Navigator & \{ standalone\?: boolean \}\)\.standalone === true/);
  assert.match(standaloneHookSource, /navigator\.maxTouchPoints > 0/);
  assert.match(standaloneHookSource, /addEventListener\("change", update\)/);
  // A bar that grows by the inset, so its own padding never spends its own height. The
  // height is the band token, and the token is 48px for a thumb (the touch tier), so the
  // installed app's bar stays level with the panel's 48px strip and the inset is added on
  // top of it.
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\] \{[\s\S]*?--app-safe-area-top: max\(59px, env\(safe-area-inset-top, 0px\)\);[\s\S]*?--app-safe-area-bottom: max\(20px, env\(safe-area-inset-bottom, 0px\)\);/);
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\] \.app-topbar \{[\s\S]*?height: calc\(var\(--app-topbar-h\) \+ var\(--app-safe-area-top\)\) !important;[\s\S]*?padding-top: var\(--app-safe-area-top\) !important;/);
  // The sidebar and the right panel are fixed overlays on a phone: the shell's
  // padding never reaches them, and the app's bottom inset must not be 0.
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\] :is\(\.sidebar-container, \.right-panel-container\) \{[\s\S]*?padding-top: var\(--app-safe-area-top\);/);
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\] \.app-shell \{[\s\S]*?padding-bottom: var\(--app-safe-area-bottom\) !important;/);
  // A workspace page's centred title row pays the top inset **once**. The installed app's
  // floor (59px) and the live env() inset name the same band — viewport-fit=cover makes a
  // modern home-screen iPhone report the real inset, not 0 — and the sum (59 + 59 + 2) is
  // taller than the whole 107px bar: the "Tasks" label landed at the bar's bottom edge,
  // cut in half under the header, while the tab (both halves 0) centred it.
  assert.match(nativeThemeSource, /\.app-topbar:has\(\.app-topbar-page-icon\) \.app-topbar-title-line \{[\s\S]*?padding-top: calc\(max\(var\(--app-safe-area-top, 0px\), env\(safe-area-inset-top, 0px\)\) \+ 2px\);/);
  // The phone tab's bottom inset lives in two inline styles (ChatWindow.tsx): the chat
  // column's `paddingBottom: env(safe-area-inset-bottom)` and the composer overlay's
  // `bottom: env(safe-area-inset-bottom)`. In a tab that reads 0 and the shell's floor is
  // the whole story; in the installed app it is 34px and all three stack, floating the
  // composer ~100px above the home indicator over a dead band of shell background. In the
  // app the shell's `--app-safe-area-bottom` padding is the one inset, so the inline pair
  // yields to it.
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\] \.chat-window \{[\s\S]*?padding-bottom: 0 !important;/);
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\] \.chat-composer-overlay \{[\s\S]*?bottom: 0 !important;/);
  // The keyboard covers the home-indicator band, so the shell's floor drops with it and
  // the composer sits flush on the keyboard, as it does in a tab.
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\]\[data-keyboard-open\] \.app-shell \{[\s\S]*?padding-bottom: 0 !important;/);
  // Landscape: the notch is on a side, as in settings.css's own landscape block.
  assert.match(nativeThemeSource, /@media \(orientation: landscape\) \{[\s\S]*?html\[data-standalone-safe-area\] \.app-shell \{[\s\S]*?padding-left: max\(59px, env\(safe-area-inset-left, 0px\)\) !important;[\s\S]*?padding-right: max\(59px, env\(safe-area-inset-right, 0px\)\) !important;/);
  // Fixed chrome pinned to a viewport edge: the notice shelf is pinned to the top,
  // and the shell's padding (and the bar's new height) never reaches it. Each rule
  // repeats the offset of the rule it moves, so the installed app keeps a tab's
  // placement, one inset lower.
  // The workspace toggle must NOT be one of them: it is a topbar control, and the
  // topbar's rule above grows by the inset. It used to be a fixed plate over the
  // topbar's right edge, where the topbar's own z-index (200) and opaque background
  // painted over it, and a phone got no way to open the workspace at all.
  assert.doesNotMatch(nativeThemeSource, /\.right-panel-toggle-button/);
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\] \.app-notice-shelf \{[\s\S]*?top: calc\(60px \+ var\(--app-safe-area-top\)\);/);
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\] \.image-preview-dialog \{[\s\S]*?padding-top: var\(--app-safe-area-top\);/);
  // The two fixed overlays end at the window's bottom edge, where the shell's
  // padding cannot reach them: the sidebar's settings row and the panel's body
  // (a file tree, a terminal) sit on the home indicator.
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\] :is\(\.sidebar-container, \.right-panel-container\) \{[\s\S]*?padding-bottom: var\(--app-safe-area-bottom\);/);
  // The terminal's extra-keys strip sits under the panel's header, not at the
  // window's bottom edge, so the bottom inset belongs to nothing there: both the
  // base rule and the installed-app rule pad 0 (globals.css's env() padding is
  // overridden by the fork's rule).
  assert.match(nativeThemeSource, /\.terminal-extra-keys \{[\s\S]*?padding-bottom: 0;/);
  assert.match(nativeThemeSource, /html\[data-standalone-safe-area\]:not\(\[data-keyboard-open\]\) \.terminal-extra-keys \{[\s\S]*?padding-bottom: 0;/);
  assert.doesNotMatch(nativeThemeSource, /:not\(\[data-keyboard-open\]\) \.terminal-extra-keys \{\s*padding-bottom: var\(--app-safe-area-bottom\)/);
  // The installed app's viewport comes from the manifest in Chromium, and from
  // the page's meta tag in Safari (no Safari version reads the manifest's
  // `viewport`). Both must say viewport-fit=cover: without it every safe-area
  // inset is 0, which is how the installed app ended up under the notch.
  assert.match(manifestSource, /viewport: "width=device-width, initial-scale=1, viewport-fit=cover"/);
});

test("collapses secondary composer chrome while the mobile keyboard is open", () => {
  assert.match(viewportHookSource, /root\.dataset\.keyboardOpen = "true"/);
  assert.match(viewportHookSource, /delete root\.dataset\.keyboardOpen/);
  // Every selector the keyboard rules target must exist on the element it
  // means; a renamed class would otherwise leave the rule silently dead.
  // The fork's composer chrome carries its own class. It used to be hidden under
  // the keyboard as upstream hides its own row, and the phone's user asked for that
  // back: with the strip hidden the composer kept only `+` and Send, so the model,
  // the reasoning, the tools and the side-chat bubble were unreachable while typing.
  // The rule is gone; the row's geometry must survive the keyboard, so what is pinned
  // here is the row's own fill and Send's corner.
  assert.match(chatInputSource, /className="chat-composer-editor"/);
  assert.match(chatInputSource, /className="chat-composer-actions"/);
  assert.doesNotMatch(nativeThemeSource, /html\[data-keyboard-open\] \.chat-composer-controls \{\s*display: none/);
  assert.match(nativeThemeSource, /\.chat-composer-editor > \.chat-input-textarea \{[\s\S]*?box-sizing: border-box;/);
  assert.match(nativeThemeSource, /\.chat-composer-actions > \.composer-send-button \{[\s\S]*?margin-left: auto;/);
  assert.match(chatInputSource, /className=\{compact \? undefined : `chat-input-shell\$\{inlinePlacement \? " is-inline" : ""\}`\}/);
  assert.match(chatWindowSource, /className="chat-window chat-content /);
  // Phone landscape exceeds the 640px breakpoint but has the least height.
  // upstream splits the rule so its model picker can stay open (#1271).
  assert.match(cssSource, /@media \(max-width: 640px\), \(pointer: coarse\) and \(max-height: 500px\) \{\s*html\[data-keyboard-open\] \.extension-status-shelf \{\s*display: none !important;/);
  assert.match(cssSource, /html\[data-keyboard-open\] \.chat-input-controls:not\(:has\(\.model-selector \[role="listbox"\]\)\) \{\s*display: none !important;/);
  assert.match(cssSource, /html\[data-keyboard-open\] \.chat-content \{\s*padding-bottom: 0 !important;/);
  assert.match(cssSource, /html\[data-keyboard-open\] \.chat-input-shell \{\s*padding-bottom: 6px !important;/);
  // The main composer's send is icon-only (phone and desktop) but keeps an
  // accessible name; only the compact quote composer shows the label.
  assert.match(chatInputSource, /aria-label=\{showStop \? stopLabel : sendLaterPress \? t\("chat\.send"\) : isStreaming \? t\("chat\.queueMessage"\) : sendIsContinue \? t\("chat\.sendContinue"\) : t\("chat\.send"\)\}/);
  assert.match(chatInputSource, /\{compact && t\(showStop \? "chat\.stop" : "chat\.send"\)\}/);
});

test("keeps Settings › MCP usable in the 190px phone sidebar", () => {
  // Phones stack the sidebar above the detail pane and give it 190px.
  assert.match(settingsCssSource, /@media \(max-width: 640px\) \{[\s\S]*?\.config-sidebar \{[\s\S]*?height: 190px;/);
  // Code mode is the first row, so it stays in view however many servers follow.
  const list = mcpConfigSource.slice(mcpConfigSource.indexOf("<ConfigSidebarList>"));
  assert.ok(list.indexOf("<McpCodemodeRow") < list.indexOf("<McpServerGroupList"));
  // A row keeps the shared 30px height: its badge never wraps and gives way to the name.
  const badge = cssRule(settingsCssSource, ".mcp-sidebar-badge");
  for (const declaration of ["flex-shrink: 0;", "max-width: 45%;", "overflow: hidden;", "text-overflow: ellipsis;", "white-space: nowrap;"]) {
    assert.ok(badge.includes(declaration), declaration);
  }
  // An empty group says so in small type rather than a full message block.
  assert.match(cssRule(settingsCssSource, ".mcp-sidebar-group-empty"), /font-size: 11px;/);
  // Long commands, URLs and names wrap inside the narrow detail pane instead of widening it.
  assert.match(cssRule(settingsCssSource, ".mcp-config-chip"), /max-width: 100%;[\s\S]*?overflow-wrap: anywhere;[\s\S]*?white-space: normal;/);
  assert.match(cssRule(settingsCssSource, ".mcp-config-chips"), /flex-wrap: wrap;/);
  assert.match(cssRule(settingsCssSource, ".mcp-config-line"), /overflow-wrap: anywhere;/);
  // Sign in and Sign out wrap below each other, and the paste box gives way to its button.
  assert.match(cssRule(settingsCssSource, ".mcp-sign-in-actions"), /flex-wrap: wrap;/);
  assert.match(cssRule(settingsCssSource, ".oauth-paste-input"), /min-width: 0;/);
  // The add pane's inputs and notes take the pane's width, and its paste box grows only downwards.
  assert.match(cssRule(settingsCssSource, ".mcp-add-input"), /width: 100%;[\s\S]*?min-width: 0;/);
  assert.match(cssRule(settingsCssSource, ".mcp-add-note"), /overflow-wrap: anywhere;/);
  assert.match(cssRule(settingsCssSource, ".config-add-source-input.is-multiline"), /resize: vertical;[\s\S]*?overflow: auto;/);
  // Every .mcp-* class the panel (its Sign-in row, its add pane) renders has a rule, so a rename
  // cannot leave a class unstyled. app/settings.css is upstream's byte for byte and may also style
  // classes of upstream's own MCP detail layout, which the fork does not ship.
  const styled = new Set([...settingsCssSource.matchAll(/\.(mcp-[a-z-]+)/g)].map((match) => match[1]));
  const rendered = new Set([...`${mcpConfigSource}\n${mcpSignInSource}\n${mcpAddSource}`.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)]
    .flatMap((match) => (match[1] ?? match[2]).split(/\s+/))
    .filter((name) => name.startsWith("mcp-")));
  assert.deepEqual([...rendered].filter((name) => !styled.has(name)).sort(), []);
});
