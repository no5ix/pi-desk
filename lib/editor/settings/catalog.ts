/**
 * The table of Monaco options Pi Desk exposes, and the conversion from that table
 * to the object `monaco.editor.create()` / `editor.updateOptions()` take.
 *
 * One row per option, and the row's identity is the **VS Code setting id**
 * (`editor.minimap.enabled`) paired with the **Monaco option path**
 * (`["minimap","enabled"]`). The ids, their types, their accepted values, their
 * ranges, their defaults and their English descriptions are not written here:
 * they are read out of the installed package by
 * `scripts/generate-monaco-keys.mjs` into `monaco-generated.ts`, so this app
 * cannot offer a control for an option that does not exist, invent an enum value,
 * or quote a default that a Monaco upgrade changed. A row whose id is not in that
 * table is a bug that throws at import — `catalog.test.mjs` is the same rule as a
 * test.
 *
 * What this file *does* own:
 *  - **which** options get a row (the app's choice, not Monaco's whole surface);
 *  - **where** each sits in Settings › Editor;
 *  - the **Pi Desk default**: the value the app shipped with before this page
 *    existed, taken from the options `components/CodeEditor.tsx` used to hard-code
 *    (no minimap, no scroll past the end, Tab completes, Enter never commits a
 *    suggestion). A row with no Pi Desk default takes Monaco's, so installing
 *    this page changes nothing;
 *  - a **caveat** where an option needs a piece Pi Desk does not ship: there is no
 *    language service here, so `editor.formatOnType` and friends are real Monaco
 *    options with nothing to format. The row says so rather than pretending.
 */

import { MONACO_OPTION_SCHEMA, MONACO_VERSION, type MonacoOptionSchema } from "./monaco-generated.ts";

export type EditorSettingValue = string | number | boolean | number[];
export type EditorSettingType = "boolean" | "string" | "number" | "enum" | "numbers";
export type EditorSettingControl = "switch" | "select" | "number" | "text" | "numbers";

/** The subsections of Settings › Editor, in nav order. `keybindings` and `json` carry no rows. */
export const EDITOR_SECTIONS = [
  "general",
  "appearance",
  "typography",
  "indentation",
  "formatting",
  "cursorScrolling",
  "suggestions",
  "navigation",
  "folding",
  "advanced",
  "keybindings",
  "json",
] as const;
export type EditorSettingsSection = (typeof EDITOR_SECTIONS)[number];

/** The sections that list settings rows. */
export const EDITOR_ROW_SECTIONS = EDITOR_SECTIONS.filter(
  (section) => section !== "keybindings" && section !== "json",
) as Exclude<EditorSettingsSection, "keybindings" | "json">[];

/** The settings layers, lowest precedence first. */
export const EDITOR_SCOPES = ["global", "language", "file"] as const;
export type EditorSettingsScope = (typeof EDITOR_SCOPES)[number];

export interface EditorSetting {
  /** The VS Code setting id: `editor.minimap.enabled`. */
  readonly id: string;
  /** The Monaco option path: `["minimap", "enabled"]`. */
  readonly monaco: readonly string[];
  /** The message-key suffix: `minimapEnabled`. */
  readonly key: string;
  /**
   * The row's English name, read off the id: `editor.minimap.enabled` → "Minimap
   * enabled". The id is printed beside the row, so a name the app derived is
   * always checkable against the editor's own spelling, and no translation table
   * of 250 entries can drift from the option list.
   */
  readonly label: string;
  readonly type: EditorSettingType;
  readonly control: EditorSettingControl;
  readonly section: EditorSettingsSection;
  /** For an enum: Monaco's accepted values, in Monaco's own order. */
  readonly options: readonly string[] | null;
  /**
   * Where the stored word stands for a value Monaco types as a boolean (the
   * `boolean | "active"` and `boolean | "immediate"` options), the values a row
   * accepts that the schema does not list as an `enum`.
   */
  readonly optionSource: "schema" | "declared";
  /** The words Monaco gives each enum value, when it ships any. */
  readonly optionDescriptions: readonly string[] | null;
  /**
   * What Monaco ships, read out of the installed source. Never written by a
   * button: it is shown as the row's note. `unknown` because the source states a
   * few defaults as arrays (`editor.rulers`), and one as a number the option's
   * words spell differently.
   */
  readonly monacoDefault: unknown;
  /** The default as the installed source spells it, for a default Monaco computes. */
  readonly monacoDefaultRaw: string | null;
  /** What Pi Desk ships, and what Restore default writes. `null` is "automatic":
   *  the row writes nothing and Monaco computes the value (a font family per
   *  platform, a line height from the font, a lightbulb mode from the theme). */
  readonly default: EditorSettingValue | null;
  readonly min: number | null;
  readonly max: number | null;
  readonly step: number;
  /** Monaco's own English description; the fallback when there is no translation. */
  readonly description: string | null;
  /** An option whose effect needs a piece Pi Desk does not ship. */
  readonly caveat: "languageService" | "screenReader" | null;
  /** The app writes this one per file (the viewer's own wrap toggle). */
  readonly fileScoped: boolean;
}

/** The extras a row can declare: the caveats, the file scope, a step, a word list. */
interface RowExtras extends Partial<Pick<EditorSetting, "caveat" | "fileScoped" | "step">> {
  options?: readonly string[];
}

/** A row: the id, optionally a Pi Desk default, optionally extras. */
type RowSpec = string | [string, (EditorSettingValue | null)?] | [string, (EditorSettingValue | null)?, RowExtras?];

/**
 * `editor.minimap.enabled` → `["minimap", "enabled"]`. The ids in this table are
 * the ids Monaco documents, and a Monaco option's path is its id minus the
 * `editor.` prefix — which is exactly why the VS Code ids are the key.
 */
/**
 * `editor.guides.bracketPairs` → "Guides bracket pairs". The camel case split is
 * the only trick: the id's own words are the name, in the order Monaco wrote them.
 */
export function labelFromId(id: string): string {
  const words = id
    .replace(/^editor\./, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._\s]+/g, " ")
    .toLowerCase()
    .split(" ")
    .filter(Boolean);
  if (words.length === 0) return id;
  return words.map((word, index) => (index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word)).join(" ");
}

/** Is this id a setting the installed Monaco has, and this app exposes? */
export function isEditorSettingId(id: string): boolean {
  return EDITOR_SETTING_BY_ID.has(id.trim());
}

/**
 * The Monaco option path an id names, split into segments:
 * `editor.minimap.enabled` → `["minimap", "enabled"]`. This is how a stored value
 * is written into an option object.
 */
export function monacoKeyOf(id: string): string[] {
  return pathOf(id);
}

/** The message-key suffix of an id: `editor.minimap.enabled` → `minimapEnabled`. */
export function messageKeyOf(id: string): string {
  return keyOf(id);
}

function pathOf(id: string): string[] {
  return id.replace(/^editor\./, "").split(".");
}

/** `editor.minimap.enabled` → `minimapEnabled`. */
function keyOf(id: string): string {
  return pathOf(id).map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1))).join("");
}

const SCHEMA_BY_ID: Map<string, MonacoOptionSchema> = new Map(MONACO_OPTION_SCHEMA.map((schema) => [schema.id, schema]));

function typeOf(schema: MonacoOptionSchema, extraOptions?: readonly string[]): EditorSettingType {
  if (extraOptions && extraOptions.length > 0) return "enum";
  if (schema.enum && schema.enum.length > 0) return "enum";
  // The schema's `type` is a JSON-schema string, and a few options spell it
  // loosely (`letterSpacing` says "string"). The default they ship is the
  // stronger answer about what the value really is.
  if (typeof schema.default === "boolean") return "boolean";
  if (typeof schema.default === "number") return "number";
  if (schema.type === "boolean") return "boolean";
  if (schema.type === "number" || schema.type === "integer") return "number";
  if (schema.type.includes("array")) return "numbers";
  return "string";
}

function controlOf(type: EditorSettingType): EditorSettingControl {
  if (type === "boolean") return "switch";
  if (type === "enum") return "select";
  if (type === "number") return "number";
  if (type === "numbers") return "numbers";
  return "text";
}

/** The range the schema states, widened for the values the app itself ships. */
function rangeOf(schema: MonacoOptionSchema, value: EditorSettingValue | null): { min: number | null; max: number | null } {
  const min = schema.minimum ?? null;
  const max = schema.maximum ?? null;
  if (typeof value !== "number") return { min, max };
  return {
    min: min === null ? Math.min(0, value) : Math.min(min, value),
    max: max === null ? Math.max(1000, value) : Math.max(max, value),
  };
}

function buildRow(section: EditorSettingsSection, spec: RowSpec): EditorSetting {
  const id = typeof spec === "string" ? spec : spec[0];
  const schema = SCHEMA_BY_ID.get(id);
  if (!schema) {
    throw new Error(
      `lib/editor/settings/catalog.ts: "${id}" is not an option of the installed Monaco ${MONACO_VERSION}. `
      + "Either drop the row or run `node scripts/generate-monaco-keys.mjs` after a Monaco bump.",
    );
  }
  const override = typeof spec === "string" ? undefined : spec[1];
  const extras = (typeof spec === "string" ? undefined : spec[2]) ?? {};
  const type = typeOf(schema, extras.options);
  const declaredOptions = extras.options && extras.options.length ? extras.options : null;
  // No Pi Desk default and no literal default in the source means "automatic":
  // the app writes nothing, and Monaco's own validator decides (the font family
  // per platform, the line height from the font, the lightbulb mode).
  const defaultValue: EditorSettingValue | null = override !== undefined
    ? override
    : (schema.default === undefined || schema.default === null
      ? null
      : Array.isArray(schema.default) ? ((schema.default[0] ?? 0) as EditorSettingValue) : (schema.default as EditorSettingValue));
  const { min, max } = rangeOf(schema, defaultValue);
  const schemaOptions = schema.enum && schema.enum.length ? schema.enum.map(String) : null;
  const options = declaredOptions ?? schemaOptions;
  const defaultValueIsAllowed = defaultValue === null || options === null
    || typeof defaultValue !== "string"
    || options.includes(defaultValue);
  return {
    id,
    monaco: pathOf(id),
    key: keyOf(id),
    label: labelFromId(id),
    type,
    control: controlOf(type),
    section,
    options,
    optionSource: declaredOptions ? "declared" : "schema",
    optionDescriptions: schema.enumDescriptions && schema.enumDescriptions.length ? schema.enumDescriptions : null,
    monacoDefault: schema.default === undefined ? null : schema.default,
    monacoDefaultRaw: schema.defaultRaw,
    default: defaultValueIsAllowed ? defaultValue : options?.[0] ?? defaultValue,
    min,
    max,
    step: extras.step ?? (type === "number" ? 1 : 1),
    description: schema.description,
    caveat: extras.caveat ?? null,
    fileScoped: extras.fileScoped ?? false,
  };
}

/** Rows whose real effect needs a language service Pi Desk does not ship. */
const LS = { caveat: "languageService" } as const;

/**
 * The accepted words of the options Monaco types as a union (`boolean |
 * "immediate"`, `boolean | "inherit"`) and therefore documents as a string, not
 * an `enum`. The app stores the word; `monacoValueOf` turns the words `true` and
 * `false` into the booleans Monaco wants. The words are Monaco's own — the union
 * member names in `IQuickSuggestionsOptions`, `IUnicodeHighlightOptions` and
 * `ShowLightbulbIconMode` in the installed source.
 */
const QUICK_SUGGESTION_VALUES = ["true", "false", "immediate"] as const;
const UNICODE_HIGHLIGHT_VALUES = ["true", "false", "inherit"] as const;
const LIGHTBULB_VALUES = ["on", "onCode", "off"] as const;
const GOTO_LOCATION_VALUES = ["peek", "gotoAndPeek", "goto"] as const;

/** The catalog, section by section, in the order the page shows it. */
const CATALOG: readonly (readonly [EditorSettingsSection, readonly RowSpec[]])[] = [
  ["general", [
    "editor.readOnly",
    "editor.domReadOnly",
    "editor.accessibilitySupport",
    // The panel resizes, so the editor has to watch its own box: the shipped editor
    // passed `automaticLayout: true`, and Monaco's schema default is false. Without it
    // an editor mounted in the right panel keeps the width it was born with.
    ["editor.automaticLayout", true],
    "editor.contextmenu",
    "editor.tabFocusMode",
    "editor.columnSelection",
    "editor.mouseStyle",
    "editor.selectionClipboard",
    "editor.emptySelectionClipboard",
    "editor.copyWithSyntaxHighlighting",
    "editor.unusualLineTerminators",
    "editor.fixedOverflowWidgets",
    "editor.ariaRequired",
    ["editor.screenReaderAnnounceInlineSuggestion", undefined, { caveat: "screenReader" }],
    ["editor.accessibilityPageSize", undefined, { caveat: "screenReader" }],
    ["editor.linkedEditing", undefined, LS],
    ["editor.renameOnType", undefined, LS],
    ["editor.wordWrap", "off", { fileScoped: true }],
    "editor.wordWrapColumn",
    // The shipped editor asked for `deepIndent` by name, and Monaco's own default is
    // `same`: a wrapped list item, a call chain or a nested object keeps its shape on
    // screen only with the deeper indent. "Wrap long lines" without it turns an
    // indented block into a wall of text at column one, so the app's value is the
    // record's default and the row can still be moved.
    ["editor.wrappingIndent", "deepIndent"],
    "editor.wrappingStrategy",
    "editor.wordSeparators",
    ["editor.padding.top", 8],
    ["editor.padding.bottom", 8],
  ]],
  ["appearance", [
    "editor.lineNumbers",
    ["editor.lineNumbersMinChars", 3],
    ["editor.glyphMargin", false],
    "editor.lineDecorationsWidth",
    "editor.revealHorizontalRightPadding",
    "editor.selectOnLineNumbers",
    "editor.roundedSelection",
    // The shipped editor's row: gutter *and* line, the whole row lit. Monaco's default
    // lights the line only, which reads as a thinner editor.
    ["editor.renderLineHighlight", "all"],
    "editor.renderLineHighlightOnlyWhenFocus",
    "editor.renderWhitespace",
    // Control characters stay invisible until a file is chosen to show them; the
    // shipped editor renders them nowhere, and Monaco's default paints them.
    ["editor.renderControlCharacters", false],
    "editor.experimentalWhitespaceRendering",
    "editor.renderFinalNewline",
    ["editor.overviewRulerLanes", 0],
    ["editor.overviewRulerBorder", false],
    ["editor.hideCursorInOverviewRuler", true],
    "editor.stopRenderingLineAfter",
    ["editor.minimap.enabled", false],
    "editor.minimap.autohide",
    "editor.minimap.side",
    "editor.minimap.size",
    "editor.minimap.showSlider",
    ["editor.minimap.renderCharacters", false],
    "editor.minimap.maxColumn",
    "editor.minimap.scale",
    "editor.minimap.showRegionSectionHeaders",
    "editor.minimap.showMarkSectionHeaders",
    "editor.minimap.sectionHeaderFontSize",
    "editor.minimap.sectionHeaderLetterSpacing",
    ["editor.stickyScroll.enabled", false],
    "editor.stickyScroll.maxLineCount",
    "editor.stickyScroll.defaultModel",
    "editor.stickyScroll.scrollWithEditor",
    ["editor.renderValidationDecorations", undefined, LS],
    "editor.colorDecorators",
    "editor.defaultColorDecorators",
    "editor.colorDecoratorsActivatedOn",
    "editor.colorDecoratorsLimit",
    ["editor.rulers", []],
  ]],
  ["typography", [
    "editor.fontFamily",
    "editor.fontSize",
    "editor.fontWeight",
    "editor.lineHeight",
    ["editor.letterSpacing", 0, { step: 0.1 }],
    "editor.fontLigatures",
    "editor.fontVariations",
    "editor.disableLayerHinting",
    "editor.disableMonospaceOptimizations",
    "editor.codeLensFontFamily",
    "editor.codeLensFontSize",
    "editor.suggestFontSize",
    "editor.suggestLineHeight",
    ["editor.inlayHints.fontFamily", undefined, LS],
    ["editor.inlayHints.fontSize", undefined, LS],
    "editor.inlineSuggest.fontFamily",
    "editor.wordSegmenterLocales",
    // The three word-wrap levers. `wordWrap` alone says "wrap"; these say where a
    // line may break, which is the setting a CJK or a Lisp user reaches for.
    "editor.wordBreak",
    "editor.wordWrapBreakAfterCharacters",
    "editor.wordWrapBreakBeforeCharacters",
  ]],
  ["indentation", [
    ["editor.tabSize", 2],
    "editor.indentSize",
    ["editor.insertSpaces", true],
    // Monaco's own default, and what this app did before the settings existed: a
    // file's own indentation is read when it opens, and a file with nothing to read
    // falls back to `editor.tabSize`. Off, the settings decide every file.
    ["editor.detectIndentation", true],
    "editor.trimAutoWhitespace",
    "editor.useTabStops",
    "editor.stickyTabStops",
    ["editor.autoIndent", "advanced"],
    "editor.autoSurround",
  ]],
  ["formatting", [
    ["editor.formatOnPaste", false, LS],
    ["editor.formatOnType", false, LS],
    "editor.autoClosingBrackets",
    "editor.autoClosingQuotes",
    "editor.autoClosingComments",
    "editor.autoClosingDelete",
    "editor.autoClosingOvertype",
    "editor.dragAndDrop",
    "editor.dropIntoEditor.enabled",
    "editor.dropIntoEditor.showDropSelector",
    "editor.pasteAs.enabled",
    "editor.pasteAs.showPasteSelector",
    // Alt adds a cursor, the way the shipped editor has always done it. The schema's
    // own default is not a literal (`altKey` is not in the enum Monaco prints), so the
    // generator nulls it and this row is the only place the value is written.
    ["editor.multiCursorModifier", "alt"],
    "editor.multiCursorMergeOverlapping",
    "editor.multiCursorPaste",
    "editor.multiCursorLimit",
    ["editor.tabCompletion", "on"],
    "editor.snippetSuggestions",
    "editor.comments.insertSpace",
    "editor.comments.ignoreEmptyLines",
  ]],
  ["cursorScrolling", [
    "editor.cursorStyle",
    "editor.cursorWidth",
    ["editor.cursorBlinking", "smooth"],
    ["editor.cursorSmoothCaretAnimation", "on"],
    "editor.cursorSurroundingLines",
    "editor.cursorSurroundingLinesStyle",
    ["editor.smoothScrolling", true],
    ["editor.scrollBeyondLastLine", false],
    "editor.scrollBeyondLastColumn",
    "editor.mouseWheelZoom",
    ["editor.mouseWheelScrollSensitivity", 1, { step: 0.1 }],
    ["editor.fastScrollSensitivity", 5, { step: 0.5 }],
    "editor.scrollPredominantAxis",
    "editor.scrollbar.vertical",
    "editor.scrollbar.horizontal",
    ["editor.scrollbar.useShadows", false],
    ["editor.scrollbar.verticalScrollbarSize", 10],
    ["editor.scrollbar.horizontalScrollbarSize", 10],
    "editor.scrollbar.verticalSliderSize",
    "editor.scrollbar.horizontalSliderSize",
    "editor.scrollbar.arrowSize",
    "editor.scrollbar.verticalHasArrows",
    "editor.scrollbar.horizontalHasArrows",
    "editor.scrollbar.scrollByPage",
    "editor.scrollbar.handleMouseWheel",
    "editor.scrollbar.alwaysConsumeMouseWheel",
    "editor.find.addExtraSpaceOnTop",
    "editor.find.loop",
    "editor.find.cursorMoveOnType",
    "editor.find.seedSearchStringFromSelection",
    "editor.find.autoFindInSelection",
  ]],
  ["suggestions", [
    ["editor.quickSuggestions.other", "true", { options: QUICK_SUGGESTION_VALUES }],
    ["editor.quickSuggestions.comments", false, { options: QUICK_SUGGESTION_VALUES }],
    ["editor.quickSuggestions.strings", false, { options: QUICK_SUGGESTION_VALUES }],
    "editor.quickSuggestionsDelay",
    "editor.suggestOnTriggerCharacters",
    ["editor.acceptSuggestionOnEnter", "off"],
    ["editor.acceptSuggestionOnCommitCharacter", false],
    "editor.suggestSelection",
    "editor.suggest.matchOnWordStartOnly",
    "editor.suggest.preview",
    "editor.suggest.previewMode",
    "editor.suggest.insertMode",
    "editor.suggest.filterGraceful",
    ["editor.suggest.localityBonus", true],
    "editor.suggest.shareSuggestSelections",
    "editor.suggest.snippetsPreventQuickSuggestions",
    "editor.suggest.selectionMode",
    "editor.suggest.showIcons",
    "editor.suggest.showStatusBar",
    "editor.suggest.showInlineDetails",
    "editor.suggest.showWords",
    ["editor.suggest.showKeywords", false],
    ["editor.suggest.showSnippets", false],
    ["editor.suggest.showClasses", false],
    ["editor.suggest.showFunctions", false],
    ["editor.suggest.showVariables", false],
    ["editor.suggest.showMethods", false],
    ["editor.suggest.showFields", false],
    ["editor.suggest.showConstructors", false],
    ["editor.suggest.showProperties", false],
    ["editor.suggest.showModules", false],
    ["editor.suggest.showInterfaces", false],
    ["editor.suggest.showStructs", false],
    ["editor.suggest.showTypeParameters", false],
    ["editor.suggest.showReferences", false],
    ["editor.suggest.showColors", false],
    ["editor.suggest.showFiles", false],
    ["editor.suggest.showFolders", false],
    ["editor.suggest.showUsers", false],
    ["editor.suggest.showIssues", false],
    ["editor.suggest.showUnits", false],
    ["editor.suggest.showValues", false],
    ["editor.suggest.showConstants", false],
    ["editor.suggest.showEnums", false],
    ["editor.suggest.showEnumMembers", false],
    ["editor.suggest.showEvents", false],
    ["editor.suggest.showOperators", false],
    ["editor.suggest.showDeprecated", false],
    ["editor.inlineSuggest.enabled", false],
    "editor.inlineSuggest.mode",
    "editor.inlineSuggest.showToolbar",
    "editor.inlineSuggest.suppressSuggestions",
    "editor.inlineSuggest.keepOnBlur",
    ["editor.inlineCompletionsAccessibilityVerbose", undefined, { caveat: "screenReader" }],
    ["editor.parameterHints.enabled", false, LS],
    "editor.parameterHints.cycle",
    ["editor.hover.enabled", false, LS],
    "editor.hover.delay",
    "editor.hover.sticky",
    "editor.hover.above",
    "editor.hover.hidingDelay",
  ]],
  ["navigation", [
    "editor.matchBrackets",
    // The schema's default is not a literal (`defaults.enabled`), so the generator
    // nulls it; the shipped editor turns bracket colouring on, and this is where that
    // intent is written now.
    ["editor.bracketPairColorization.enabled", true],
    "editor.bracketPairColorization.independentColorPoolPerBracketType",
    ["editor.guides.bracketPairs", "true"],
    "editor.guides.bracketPairsHorizontal",
    "editor.guides.highlightActiveBracketPair",
    "editor.guides.highlightActiveIndentation",
    "editor.selectionHighlight",
    "editor.occurrencesHighlight",
    "editor.links",
    "editor.definitionLinkOpensInPeek",
    "editor.peekWidgetDefaultFocus",
    "editor.stablePeek",
    ["editor.gotoLocation.multiple", undefined, { options: GOTO_LOCATION_VALUES }],
    ["editor.gotoLocation.multipleDefinitions", undefined, { options: GOTO_LOCATION_VALUES }],
    ["editor.gotoLocation.multipleDeclarations", undefined, { options: GOTO_LOCATION_VALUES }],
    ["editor.gotoLocation.multipleImplementations", undefined, { options: GOTO_LOCATION_VALUES }],
    ["editor.gotoLocation.multipleReferences", undefined, { options: GOTO_LOCATION_VALUES }],
    ["editor.gotoLocation.multipleTypeDefinitions", undefined, { options: GOTO_LOCATION_VALUES }],
    "editor.smartSelect.selectLeadingAndTrailingWhitespace",
    "editor.smartSelect.selectSubwords",
    ["editor.showUnused", undefined, LS],
    ["editor.showDeprecated", undefined, LS],
  ]],
  ["folding", [
    "editor.folding",
    ["editor.foldingStrategy", "indentation"],
    "editor.foldingHighlight",
    "editor.foldingImportsByDefault",
    "editor.foldingMaximumRegions",
    "editor.showFoldingControls",
    "editor.unfoldOnClickAfterEndOfLine",
    "editor.guides.indentation",
  ]],
  ["advanced", [
    "editor.largeFileOptimizations",
    "editor.maxTokenizationLineLength",
    ["editor.wordBasedSuggestions", "off"],
    // The shipped editor is quiet about look-alikes. Left on, every CJK file the app
    // opens arrives with yellow squiggles on its punctuation, so the app's default is
    // off and the row is there for the reader who wants the warning back.
    ["editor.unicodeHighlight.invisibleCharacters", false, { options: UNICODE_HIGHLIGHT_VALUES }],
    ["editor.unicodeHighlight.ambiguousCharacters", false, { options: UNICODE_HIGHLIGHT_VALUES }],
    ["editor.unicodeHighlight.nonBasicASCII", "inherit", { options: UNICODE_HIGHLIGHT_VALUES }],
    ["editor.unicodeHighlight.includeComments", "inherit", { options: UNICODE_HIGHLIGHT_VALUES }],
    ["editor.unicodeHighlight.includeStrings", "inherit", { options: UNICODE_HIGHLIGHT_VALUES }],
    ["editor.inlayHints.enabled", "off", LS],
    ["editor.inlayHints.padding", undefined, LS],
    ["editor.codeLens", false, LS],
    ["editor.lightbulb.enabled", "on", { options: LIGHTBULB_VALUES, ...LS }],
    "editor.useShadowDOM",
  ]],
];

/** Every row, in section order. An id this Monaco does not know throws here. */
/**
 * The documented options this app does not turn into rows, and why.
 *
 * The page promises "everything Monaco documents". A list of 246 rows is only
 * that promise kept if the gap is named, so the ids that are not rows are written
 * down with their reason, and the test asserts the two lists and the rows cover
 * every id the installed Monaco documents. A Monaco upgrade that adds an option
 * fails there, and the new id has to be judged — a row, or a reason here.
 *
 * Four kinds of reason, and they are not the same:
 *  - the app owns it (`ariaLabel`, `tabIndex`, `extraEditorClassName`,
 *    `inDiffEditor`): a DOM/integration option of the widget, not a user setting;
 *  - its children are rows (`editor.unicodeHighlight`, `editor.quickSuggestions`):
 *    the object form is the sum of rows the page already has;
 *  - it names a command this app does not have (`editor.gotoLocation.alternative*`);
 *  - Monaco marks it experimental, deprecated, or workbench plumbing.
 */
export const EDITOR_OPTION_EXCLUSIONS: Readonly<Record<string, string>> = {
  "editor.ariaLabel": "The widget's own accessible name, set by the app per editor.",
  "editor.tabIndex": "The widget's DOM tab order, which the app sets with the panel's focus rules.",
  "editor.extraEditorClassName": "A DOM class for an embedding host; the app styles the editor through the theme sheets.",
  "editor.inDiffEditor": "Marks a diff editor; Pi Desk's diff views are rendered, not Monaco diff widgets.",
  "editor.rulers.color": "Ruler lanes are rows (`editor.rulers`); the colour is the theme's, and Pi Desk themes are the Ayu palette.",
  "editor.unicodeHighlight": "Its children are rows (allowedCharacters, allowedLocales, nonBasicASCII, invisibleCharacters, ambiguousCharacters).",
  "editor.unicodeHighlight.allowedCharacters": "A per-character map, typed as a table; the page has no table control for it.",
  "editor.unicodeHighlight.allowedLocales": "A per-locale map; the page has no table control for it.",
  "editor.quickSuggestions": "The object form; its three children (other, comments, strings) are rows.",
  "editor.language.brackets": "A language-configuration input; Pi Desk does not ship per-language bracket tables.",
  "editor.language.colorizedBracketPairs": "A language-configuration input, and bracket colouring is a row (`editor.bracketPairColorization.enabled`).",
  "editor.semanticHighlighting.enabled": "Needs a semantic tokens provider, which Pi Desk does not ship.",
  "editor.find.globalFindClipboard": "A workbench option (the shared macOS find clipboard); Monaco's standalone editor has no find widget to share it with.",
  "editor.scrollbar.ignoreHorizontalScrollbarInContentHeight": "A layout option of the workbench's editor; the panel sizes the widget.",
  "editor.experimental.asyncTokenization": "Experimental tokenization; Monaco gives no stability promise, and it changes how text is painted.",
  "editor.experimental.asyncTokenizationLogging": "Experimental tokenization diagnostics.",
  "editor.experimental.asyncTokenizationVerification": "Experimental tokenization self-check.",
  "editor.experimental.treeSitterTelemetry": "Experimental telemetry switch for a parser Pi Desk does not run.",
  "editor.experimentalInlineEdit.enabled": "Experimental inline AI edits; there is no provider behind them here.",
  "editor.experimentalInlineEdit.fontFamily": "Part of the experimental inline edit surface.",
  "editor.experimentalInlineEdit.keepOnBlur": "Part of the experimental inline edit surface.",
  "editor.experimentalInlineEdit.showToolbar": "Part of the experimental inline edit surface.",
  "editor.suggest.filteredTypes": "Deprecated: Monaco replaced it with the `editor.suggest.show*` rows, which the page has.",
  "editor.suggest.maxVisibleSuggestions": "Deprecated: the `editor.suggest.*` rows and the window's own height decide the list.",
  "editor.suggest.showCustomcolors": "Deprecated spelling of `editor.suggest.showColors`, which is a row.",
  "editor.gotoLocation.alternativeDefinitionCommand": "Names a command this app does not have; the go-to rows choose between Monaco's own commands.",
  "editor.gotoLocation.alternativeTypeDefinitionCommand": "Names a command this app does not have.",
  "editor.gotoLocation.alternativeDeclarationCommand": "Names a command this app does not have.",
  "editor.gotoLocation.alternativeImplementationCommand": "Names a command this app does not have.",
  "editor.gotoLocation.alternativeReferenceCommand": "Names a command this app does not have.",
  "editor.gotoLocation.alternativeTestsCommand": "Names a command this app does not have.",
  "editor.gotoLocation.multipleTests": "Names a command this app does not have.",
  "editor.wordWrapOverride1": "Workbench plumbing for window-size overrides; the app's `editor.wordWrap` row is the setting.",
  "editor.wordWrapOverride2": "Workbench plumbing for window-size overrides; the app's `editor.wordWrap` row is the setting.",
};

/** The ids the page covers: a row, or an exclusion with a reason. */
export function coversEditorOption(id: string): boolean {
  return EDITOR_SETTING_BY_ID.has(id) || Object.hasOwn(EDITOR_OPTION_EXCLUSIONS, id);
}

export const EDITOR_SETTINGS: readonly EditorSetting[] = CATALOG.flatMap(
  ([section, specs]) => specs.map((spec) => buildRow(section, spec)),
);

export const EDITOR_SETTING_BY_ID: Map<string, EditorSetting> = new Map(EDITOR_SETTINGS.map((setting) => [setting.id, setting]));

/** The rows of one section. */
export function editorSettingsOfSection(section: EditorSettingsSection): EditorSetting[] {
  return EDITOR_SETTINGS.filter((setting) => setting.section === section);
}

/** The values Pi Desk ships, as a record of setting id → value. "Automatic" rows
 *  are absent: writing them would replace what Monaco computes for this platform. */
export function editorDefaultsRecord(): Record<string, EditorSettingValue> {
  const record: Record<string, EditorSettingValue> = {};
  for (const setting of EDITOR_SETTINGS) {
    if (setting.default !== null) record[setting.id] = setting.default;
  }
  return record;
}

/**
 * A stored value, made usable. An out-of-range number is clamped into the
 * schema's range, a word that is not in the enum falls back to the row's default
 * (and to the first accepted value when the row is automatic).
 */
export function normalizeValue(setting: EditorSetting, raw: unknown): EditorSettingValue {
  if (setting.type === "boolean") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true") return true;
    if (raw === "false") return false;
    return setting.default ?? false;
  }
  if (setting.type === "number") {
    const value = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(value)) return setting.default ?? 0;
    const step = setting.step > 0 ? setting.step : 1;
    const rounded = step >= 1
      ? Math.round(value)
      : Math.round(Math.round(value / step) * step * 1e6) / 1e6;
    const min = setting.min ?? rounded;
    const max = setting.max ?? rounded;
    return Math.min(max, Math.max(min, rounded));
  }
  if (setting.type === "enum") {
    const text = String(raw);
    if (setting.options && setting.options.includes(text)) return text;
    return setting.default ?? setting.options?.[0] ?? "off";
  }
  if (setting.type === "numbers") {
    const list = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
    return list.map((item) => Number(item)).filter(Number.isFinite);
  }
  return typeof raw === "string" ? raw : (setting.default ?? "");
}

/** The Monaco value for a row: two VS Code ids spell a boolean as a word. */
function monacoValueOf(setting: EditorSetting, value: EditorSettingValue): EditorSettingValue {
  if (setting.type === "numbers") {
    return (Array.isArray(value) ? value : []) as unknown as number[];
  }
  if (setting.type === "enum" && typeof value === "string") {
    // `boolean | "active"` options (guides, unicodeHighlight, quickSuggestions
    // children): the app stores the word, Monaco wants the boolean it stands for.
    if (value === "true") return true;
    if (value === "false") return false;
    // A numeric enum (`editor.minimap.scale`: 1, 2, 3) is stored as a word too, so a
    // select can carry it, and so the record reads the same way everywhere. The type
    // Monaco declared is the one it is handed — its reader does arithmetic on it.
    const schema = SCHEMA_BY_ID.get(setting.id);
    const numeric = schema?.type === "number"
      || (schema?.enum ?? []).some((option) => typeof option === "number" && String(option) === value);
    if (numeric) {
      const asNumber = Number(value);
      if (Number.isFinite(asNumber)) return asNumber;
    }
  }
  return value;
}

/**
 * The option object for a record of setting ids.
 *
 * `editor.padding.top: 8` becomes `{ padding: { top: 8 } }`; the nesting is
 * derived from the id, so the table stays a list. Ids the installed Monaco does
 * not have are dropped (the record may carry keys an older version wrote).
 */
export function monacoOptionsOf(values: Record<string, EditorSettingValue>): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(values)) {
    const setting = EDITOR_SETTING_BY_ID.get(id);
    if (!setting) continue;
    const value = normalizeValue(setting, raw);
    if (value === null) continue;
    let node = options;
    const path = setting.monaco;
    for (let i = 0; i < path.length - 1; i++) {
      const part = path[i]!;
      const next = node[part] as Record<string, unknown> | undefined;
      if (next === null || typeof next !== "object" || Array.isArray(next)) node[part] = {};
      node = node[part] as Record<string, unknown>;
    }
    node[path[path.length - 1]!] = monacoValueOf(setting, value);
  }
  return options;
}

export { MONACO_VERSION, SCHEMA_BY_ID };
