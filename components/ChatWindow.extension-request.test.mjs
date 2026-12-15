import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const dialogSource = source.slice(source.indexOf("function ExtensionDialog"));
const customSource = source.slice(source.indexOf("function ExtensionCustomPanel"));

test("confines extension overlays to the content region above the composer", () => {
  assert.doesNotMatch(source, /function ExtensionRequestSheet/);
  // The content region's own ref is gone on purpose: the composer spacer effect used to paint
  // --chat-composer-inset on that node, and a per-frame inherited-custom-property write on the
  // transcript's ancestor restyles every message every frame (the Task Progress fold jitter,
  // pinned in ChatWindow.composer-follow.test.mjs). The overlays are now confined to the region
  // through the inset layer that carries the number; the containment (region first, composer
  // overlay and dock after, dialogs above both) is the same.
  assert.match(
    source,
    /className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"[\s\S]*?<div ref={chatComposerInsetLayerRef} className="chat-composer-inset-layer">[\s\S]*?<ExtensionDialog[\s\S]*?<ExtensionCustomPanel[\s\S]*?<\/div>[\s\S]*?ref={composerOverlayRef}[\s\S]*?{chatInputElement}/,
  );
  assert.match(dialogSource, /position: "absolute"[\s\S]*?inset: 0/);
  assert.match(dialogSource, /pointerEvents: "none"/);
  assert.match(dialogSource, /pointerEvents: "auto"/);
  assert.match(customSource, /position: "absolute"[\s\S]*?inset: 0/);
  // The composer floats over the content region; overlays stop at its top edge.
  assert.match(dialogSource, /bottom: "var\(--chat-composer-inset, 0px\)"/);
  assert.match(customSource, /bottom: "var\(--chat-composer-inset, 0px\)"/);
  assert.match(customSource, /pointerEvents: "none"/);
  assert.doesNotMatch(source, /z-\[100\]|zIndex: 100/);
  assert.match(customSource, /maxHeight: "min\(760px, 100%\)"/);
});

test("adds collapse without replacing cancel", () => {
  assert.match(dialogSource, /setCollapsed\(true\)/);
  assert.match(dialogSource, /chat\.extensionCollapse/);
  assert.match(dialogSource, /chat\.cancel/);
  assert.doesNotMatch(dialogSource, /chat\.extensionSkip/);
});

test("renders extension confirmation and options as markdown", () => {
  assert.match(source, /import \{ MarkdownBody \} from "\.\/MarkdownBody"/);
  assert.match(dialogSource, /<MarkdownBody>\{request\.message\}<\/MarkdownBody>/);
  assert.match(dialogSource, /role="button"[\s\S]*?data-extension-option[\s\S]*?<div inert>[\s\S]*?<MarkdownBody>\{option\}<\/MarkdownBody>/);
  assert.match(dialogSource, /ref=\{index === 0 \? focusFirstOption : undefined\}/);
});

test("preserves title newlines like pi's TUI and keeps long titles from hiding the body", () => {
  const header = dialogSource.slice(dialogSource.indexOf('role="dialog"'), dialogSource.indexOf("{request.method === \"confirm\""));
  assert.match(header, /whiteSpace: "pre-wrap", overflowWrap: "anywhere" \}\}>\{request\.title\}/);
  // The dialog's own height is content-driven (only max-height is set), so a percentage
  // cap on the header never resolves and a non-shrinkable header grows to its full text
  // height, pushing the option list and the footer past the dialog's overflow edge (#890).
  // The cap has to be viewport-based and the header has to be allowed to shrink and scroll.
  assert.match(header, /flexShrink: 1, minHeight: 0,[\s\S]*?maxHeight: "50vh", overflowY: "auto" \}\}>[\s\S]*?\{request\.title\}/);
  assert.doesNotMatch(header, /maxHeight: "50%"/);
});

test("resets collapse state when a new extension request arrives", () => {
  assert.match(source, /<ExtensionDialog key=\{extensionDialog.id\}/);
  assert.match(source, /<ExtensionCustomPanel key=\{extensionCustomUi.id\}/);
  assert.match(customSource, /if \(!collapsed\) inputRef.current\?\.focus\(\);\s*}, \[collapsed\]\)/);
});

test("MCP OAuth input exposes the authorization URL as a one-click action", () => {
  assert.match(dialogSource, /extractMcpAuthorizationUrl/);
  assert.match(dialogSource, /mcp\.openAuthorization/);
  assert.match(dialogSource, /target="_blank"\s+rel="noreferrer noopener"/);
});

test("Close answers a custom panel with the keys its TUI binds, so the phone can dismiss it and a reload has nothing to replay", () => {
  const dismiss = source.slice(source.indexOf("function dismissExtensionCustomUi"), source.indexOf("function ExtensionCustomPanel"));
  assert.ok(dismiss.length > 0, "the dismiss helper exists");
  assert.match(dismiss, /onInput\(request, "\\x1b"\);[\s\S]*?onInput\(request, "\\x03"\);/,
    "Escape first (pi's custom TUI components bind it as cancel), Ctrl-C as the fallback");
  const customCollapsed = customSource.slice(customSource.indexOf("{collapsed ? ("), customSource.indexOf('role="dialog"'));
  const customExpanded = customSource.slice(customSource.indexOf('role="dialog"'));
  assert.match(customCollapsed, /dismissExtensionCustomUi\(request, onInput\)/,
    "the collapsed chip carries its own Close: a phone user can dismiss it without expanding");
  assert.match(customExpanded, /dismissExtensionCustomUi\(request, onInput\)/);
  assert.doesNotMatch(customSource, /onClick=\{\(\) => onInput\(request, "\\x03"\)\}/,
    "the old Ctrl-C-only handler is gone: the bg-tasks manager ignores Ctrl-C, which is the dead Close");
});

test("shows how many extension requests wait behind the one on screen", () => {
  const expandedHeader = dialogSource.slice(dialogSource.indexOf('role="dialog"'), dialogSource.indexOf("{request.method === \"confirm\""));
  const collapsedButton = dialogSource.slice(dialogSource.indexOf("{collapsed ? ("), dialogSource.indexOf('role="dialog"'));
  const customCollapsed = customSource.slice(customSource.indexOf("{collapsed ? ("), customSource.indexOf('role="dialog"'));
  const customExpanded = customSource.slice(customSource.indexOf('role="dialog"'));
  const waitingSource = source.slice(source.indexOf("function ExtensionWaitingCount"), source.indexOf("function ExtensionDialog("));

  assert.match(source, /<ExtensionDialog key=\{extensionDialog.id\} request=\{extensionDialog\} waitingCount=\{waitingExtensionDialogCount\}/);
  assert.match(source, /<ExtensionCustomPanel key=\{extensionCustomUi.id\} request=\{extensionCustomUi\} waitingCount=\{waitingExtensionCustomUiCount\}/);
  assert.match(waitingSource, /if \(count <= 0\) return null;[\s\S]*?t\("chat\.extensionMoreWaiting", \{ count \}\)/);
  assert.match(expandedHeader, /chat\.extensionRequest"\)\}<\/span>\s+<ExtensionWaitingCount count=\{waitingCount\} \/>\s+\{countdown\}/);
  assert.match(collapsedButton, /<ExtensionWaitingCount count=\{waitingCount\} \/>\s+\{countdown\}/);
  assert.match(customCollapsed, /<ExtensionWaitingCount count=\{waitingCount\} \/>\s+<span[^>]*>\s+\{t\("chat\.extensionExpand"\)\}/);
  assert.match(customExpanded, /chat\.extensionPanel"\)\}<\/div>\s+<div[^>]*>\s+<ExtensionWaitingCount count=\{waitingCount\} \/>/);
});

test("fits dialogs to their code blocks and lets the user maximize them (#947)", () => {
  const dialogOnly = dialogSource.slice(0, dialogSource.indexOf("function ExtensionCustomPanel"));
  // Plain pi compatibility: nothing about size travels in the request or comes from an extension.
  assert.doesNotMatch(source, /dialogSize/);
  // A dialog opens at the historical 560px and only grows through the measured fit.
  assert.match(dialogOnly, /width: full \? "100%" : `min\(\$\{fitWidth \?\? EXTENSION_DIALOG_BASE_WIDTH\}px, 100%\)`,\s+maxHeight: full \? "100%" : "min\(760px, 100%\)"/);
  assert.match(dialogOnly, /querySelectorAll<HTMLElement>\("pre, \.markdown-table-wrap"\)/);
  assert.match(dialogOnly, /prev !== null && prev >= needed \? prev : needed/);
  assert.match(dialogOnly, /new MutationObserver\(fit\)/);
  // The maximize/restore button sits before the collapse chevron and only affects this dialog.
  assert.match(dialogOnly, /onClick=\{toggleFull\}[\s\S]*?<ExtensionSizeIcon expanded=\{full\} \/>[\s\S]*?onClick=\{\(\) => setCollapsed\(true\)\}/);
  assert.doesNotMatch(source, /pi-extension-size|localStorage\.setItem\("pi-extension/);
});

test("shows a custom panel's lines whole instead of scrolling when they are wider than 920px (#947)", () => {
  assert.match(customSource, /width: "max-content",\s+minWidth: "min\(920px, 100%\)",\s+maxWidth: "100%"/);
});
