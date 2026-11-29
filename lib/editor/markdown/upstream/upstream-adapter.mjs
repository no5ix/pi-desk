/**
 * The reference extension's scenarios, run through this app's command layer.
 *
 * An upstream test says "run command C on this document with this selection and
 * the editor holds this text with this selection". That is a question about
 * behaviour, and this app has the same pieces: a document, carets, a command,
 * an editor. So the adapter maps the upstream vocabulary onto ours and runs the
 * scenario against the real command layer through a buffer editor that answers
 * with the document, the carets, the notice and how many times the editor was
 * told to write.
 *
 * Two upstream facts have no counterpart in this app, and the adapter says so
 * instead of quietly scoring them:
 *
 *  - a setting this app does not have (the reference's `toc.omittedFromToc` is a
 *    per-file-path list this app replaces with an in-document comment);
 *  - a command id this app does not implement.
 *
 * Upstream's expected positions are what VS Code reports, and VS Code clamps a
 * position that is past the end of the document. The scenarios keep those
 * numbers, so the adapter clamps the expectation the same way before comparing;
 * that is the upstream test's own behaviour, not a fudge.
 */

import { createBufferEditor, span } from "./buffer-editor.mjs";
import { MARKDOWN_DEFAULT_SETTINGS, mergeMarkdownSettings } from "../config.ts";
import { markdownCommand, runMarkdownCommand, runMarkdownPaste } from "../commands.ts";
import { isSingleLink } from "../formatting.ts";
import { slugify } from "../slugify.ts";
import { UPSTREAM_DEFAULT_CONFIG, UPSTREAM_SCENARIOS, UPSTREAM_SLUG_CASES, UPSTREAM_LINK_CASES } from "./upstream-scenarios.mjs";
import { UPSTREAM_EXCEPTIONS, exceptionKey } from "./upstream-exceptions.mjs";

/**
 * The reference's command, and this app's. A keystroke maps to the keystroke
 * command, a palette command to the palette command; the ids are the seam the
 * compatibility suite is written against.
 */
export const COMMAND_MAP = {
  "markdown.extension.onEnterKey": "pi.markdown.list.newline",
  "markdown.extension.onShiftEnterKey": "pi.markdown.list.insertLine",
  "markdown.extension.onCtrlEnterKey": "pi.markdown.list.insertBelow",
  "markdown.extension.onTabKey": "pi.markdown.list.tab",
  "markdown.extension.onShiftTabKey": "pi.markdown.list.shiftTab",
  "markdown.extension.onBackspaceKey": "pi.markdown.list.backspace",
  "markdown.extension.onIndentLines": "pi.markdown.list.indent",
  "markdown.extension.onOutdentLines": "pi.markdown.list.outdent",
  "markdown.extension.onMoveLineUp": "pi.markdown.list.moveLineUp",
  "markdown.extension.onMoveLineDown": "pi.markdown.list.moveLineDown",
  "markdown.extension.onCopyLineUp": "pi.markdown.list.copyLineUp",
  "markdown.extension.onCopyLineDown": "pi.markdown.list.copyLineDown",
  "markdown.extension.checkTaskList": "pi.markdown.task.toggle",
  "markdown.extension.editing.toggleBold": "pi.markdown.toggleBold",
  "markdown.extension.editing.toggleItalic": "pi.markdown.toggleItalic",
  "markdown.extension.editing.toggleStrikethrough": "pi.markdown.toggleStrikethrough",
  "markdown.extension.editing.toggleCodeSpan": "pi.markdown.toggleCodeSpan",
  "markdown.extension.editing.toggleCodeBlock": "pi.markdown.toggleCodeBlock",
  "markdown.extension.editing.toggleMath": "pi.markdown.math",
  "markdown.extension.editing.toggleHeadingUp": "pi.markdown.heading.up",
  "markdown.extension.editing.toggleHeadingDown": "pi.markdown.heading.down",
  "markdown.extension.editing.toggleHeadingLevel": "pi.markdown.heading.cycle",
  "markdown.extension.editing.toggleLink": "pi.markdown.link",
  "markdown.extension.editing.toggleImage": "pi.markdown.image",
  "markdown.extension.blockquoteToggle": "pi.markdown.blockquote",
  "markdown.extension.editing.toggleList": "pi.markdown.list.cycleMarker",
  "markdown.extension.toc.create": "pi.markdown.toc.create",
  "markdown.extension.toc.update": "pi.markdown.toc.update",
  "markdown.extension.toc.addSecNumbers": "pi.markdown.toc.addNumbers",
  "markdown.extension.toc.removeSecNumbers": "pi.markdown.toc.removeNumbers",
  "editor.action.formatDocument": "pi.markdown.table.format",
};

/**
 * The reference's settings, in this app's record.
 *
 * `editor.tabSize` is the editor's option, not a Markdown setting, so it comes
 * back separately. A setting this app has no answer for is reported: the
 * scenario is scored as "not representable", never as a pass.
 */
export function mapConfig(config) {
  const settings = {};
  const editor = {};
  const unmapped = [];
  for (const [key, value] of Object.entries(config)) {
    switch (key) {
      case "markdown.extension.orderedList.marker":
        settings.orderedListMarker = value;
        break;
      case "markdown.extension.list.indentationSize":
        settings.listIndentationSize = value === "adaptive" ? "adaptive" : "tabSize";
        break;
      case "markdown.extension.bold.indicator":
        settings.boldIndicator = value;
        break;
      case "markdown.extension.italic.indicator":
        settings.italicIndicator = value;
        break;
      case "markdown.extension.toc.levels":
        if (typeof value === "string" && value.includes("..")) {
          const [from, to] = value.split("..").map((n) => Number(n.trim()));
          settings.tocLevels = [from, to];
        }
        break;
      case "markdown.extension.toc.unorderedList.marker":
        settings.tocMarker = value;
        break;
      case "markdown.extension.toc.orderedList":
        settings.tocOrderedList = value;
        break;
      case "markdown.extension.toc.plaintext":
        settings.tocPlaintext = value;
        break;
      case "markdown.extension.toc.slugifyMode":
        settings.tocSlugifyMode = value;
        break;
      case "markdown.extension.tableFormatter.delimiterRowNoPadding":
        settings.tableDelimiterRowNoPadding = value;
        break;
      case "markdown.extension.orderedList.autoRenumber":
        settings.autoRenumber = value;
        break;
      case "editor.tabSize":
        editor.tabSize = Number(value);
        break;
      case "editor.insertSpaces":
        break;
      case "markdown.extension.toc.updateOnSave":
        settings.tocUpdateOnSave = value;
        break;
      default:
        unmapped.push(key);
    }
  }
  return { settings, editor, unmapped };
}

/** Clamp an upstream position the way VS Code does, so the comparison is fair. */
export function clampExpected(lines, position) {
  const line = Math.min(Math.max(0, position.line), lines.length - 1);
  const text = lines[line] ?? "";
  return { line, column: Math.min(position.column, text.length) };
}

function orderedRange(a, b) {
  const forward = a.line < b.line || (a.line === b.line && a.column <= b.column);
  return forward ? { start: a, end: b } : { start: b, end: a };
}

/** Run one upstream scenario through this app's command layer. */
export function runUpstreamScenario(scenario, overrides = {}) {
  const mapped = mapConfig({ ...UPSTREAM_DEFAULT_CONFIG, ...scenario.config });
  // Only a setting the scenario itself asks for can be "not representable":
  // the defaults are the reference's own starting point, and the handful of
  // them this app has no switch for (the TOC's per-path omission list) are
  // context, not a requirement of the scenario.
  const asked = mapConfig(scenario.config ?? {});
  const target = COMMAND_MAP[scenario.command];
  const exception = UPSTREAM_EXCEPTIONS[exceptionKey(scenario)];
  const state = {
    unsupported: [],
    target,
  };
  if (asked.unmapped.length > 0) state.unsupported.push(`setting ${asked.unmapped.join(", ")}`);
  if (!target && scenario.command !== "markdown.extension.editing.paste") {
    state.unsupported.push(`command ${scenario.command}`);
  }
  if (exception?.skip) state.unsupported.push(exception.skip);

  const settings = mergeMarkdownSettings({ ...MARKDOWN_DEFAULT_SETTINGS, ...mapped.settings, ...overrides.settings });
  const text = scenario.lines.join("\n");
  const selection = span(
    scenario.selection.start.line,
    scenario.selection.start.column,
    scenario.selection.end.line,
    scenario.selection.end.column,
  );
  const editor = createBufferEditor(text, [selection], { tabSize: mapped.editor.tabSize ?? 4, clipboard: scenario.clipboard ?? null });
  if (state.unsupported.length === 0) {
    if (scenario.command === "markdown.extension.editing.paste") {
      runMarkdownPaste(editor, settings, scenario.clipboard ?? "");
    } else {
      const notice = runMarkdownCommand(target, editor, settings);
      if (notice) editor.state.notices.push(notice);
    }
  }

  const actualLines = editor.state.text.split("\n");
  // An intentional difference carries the expectation this app aims at, in the
  // upstream shape. The report says which scenarios are scored that way.
  const expectedLines = exception?.fork?.lines ?? scenario.expectedLines;
  const expectedSelection = exception?.fork?.selection
    ? { start: exception.fork.selection.start, end: exception.fork.selection.end ?? exception.fork.selection.start }
    : scenario.expectedSelection;
  const actual = editor.state.selections[0] ?? span(0, 0, 0, 0);
  // The whole case — text and caret — is scored against one expectation: an
  // intentional difference declares both, in the upstream shape.
  const expectedAnchor = clampExpected(expectedLines, expectedSelection.start);
  const expectedActive = clampExpected(expectedLines, expectedSelection.end);
  const expectedRange = orderedRange(expectedAnchor, expectedActive);
  return {
    ...state,
    settings,
    text: editor.state.text,
    lines: actualLines,
    expectedLines,
    textMatches: editor.state.text === expectedLines.join("\n"),
    scoredAgainstFork: Boolean(exception?.fork),
    selection: { start: actual.selection.start, end: actual.selection.end, active: actual.active },
    expected: { start: expectedRange.start, end: expectedRange.end, active: expectedActive },
    selectionMatches:
      actual.selection.start.line === expectedRange.start.line
      && actual.selection.start.column === expectedRange.start.column
      && actual.selection.end.line === expectedRange.end.line
      && actual.selection.end.column === expectedRange.end.column,
    activeMatches: actual.active.line === expectedActive.line && actual.active.column === expectedActive.column,
    upstreamText: scenario.expectedLines.join("\n"),
    editSteps: editor.state.editSteps,
    fallbacks: editor.state.fallbacks,
    notices: editor.state.notices,
    unhandled: editor.state.unhandled ?? [],
    exception,
  };
}

/** The slugify modes this app ships, keyed by the upstream enum member name. */
const SLUG_MODE_MAP = {
  GitHub: "github",
  GitLab: "gitlab",
  Gitea: "gitea",
  VisualStudioCode: "vscode",
};

/** One upstream heading/anchor pair against this app's slugifier. */
export function runSlugCase(scenarioCase) {
  const mode = SLUG_MODE_MAP[scenarioCase.mode];
  if (!mode) return { unsupported: `slugify mode ${scenarioCase.mode}` };
  const actual = slugify(scenarioCase.raw, mode);
  return { mode, actual, expected: scenarioCase.slug, matches: actual === scenarioCase.slug };
}

/** One upstream link-recognition case against this app's own predicate. */
export function runLinkCase(linkCase) {
  const actual = isSingleLink(linkCase.text);
  return { actual, expected: linkCase.isLink, matches: actual === linkCase.isLink };
}

export { UPSTREAM_SCENARIOS, UPSTREAM_SLUG_CASES, UPSTREAM_LINK_CASES, markdownCommand };
