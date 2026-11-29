/**
 * The tokenizers the `Edit` panel brings of its own.
 *
 * The two views of one file are painted by two engines: the `Source` view by
 * Prism (`refractor/all` — every grammar it knows), the `Edit` panel by Monaco's
 * Monarch tokenizer for the file's language. Monaco's set is smaller, and the
 * gap sat exactly where the everyday files are: `json`, `diff`, `makefile`,
 * `erlang`, `groovy` and `vim` have **no** Monaco tokenizer, so a `package.json`
 * opened in `Edit` was drawn in the editor's default ink — one flat colour —
 * while the `Source` panel of the same file showed keys in the property rose,
 * values in the string green and `true` in the constant purple. The app maps
 * those extensions (`lib/editor/language.ts`) and the read route highlights
 * them, so the flat ink was the normal case, not an edge.
 *
 * The grammars here close that gap. They are Monarch — a state machine over
 * lines, the same bargain Prism makes — and every scope they emit is named for
 * a role of the palette, so `scripts/build-ayu-monokai.mjs` paints it with the
 * hue the read view uses for the same construct. `lib/editor/app-grammars.test.mjs`
 * fails when a grammar emits a scope the generated theme has no rule for, which
 * is what keeps the two views one palette.
 *
 * A grammar here colours; it does not parse. It never claims to know the
 * document, and nothing else in the editor (completion, folding, the Markdown
 * layer) depends on it.
 */

/**
 * A Monarch action.
 *
 * Four shapes exist, and the grammar uses all of them: a scope name; an object
 * with a scope, the state to move to, Monarch's bracket pairing (`@open` /
 * `@close`) and the `cases` branch; an array, which is **one action per capture
 * group** (a JSON key and the colon after it are painted by two rules); and
 * `cases`, whose keys are compared against the **matched text** — a `"@name"` key
 * resolves to a keyword list on the language, never to a regular expression, and
 * Monaco throws on a RegExp there.
 */
export type MonarchAction =
  | string
  | MonarchAction[]
  | {
      token?: string;
      next?: string;
      /** Monarch's bracket pairing (`@open` / `@close`), so the editor's bracket
       *  matching follows the grammar's own idea of a pair. */
      bracket?: string;
      cases?: Record<string, string | MonarchAction>;
    };

/** One tokenizer rule: `[ regex, action ]` or `[ regex, scope, nextState ]`. */
export type MonarchRule = [RegExp, string | MonarchAction] | [RegExp, string | MonarchAction, string];

/** A Monarch language definition. The index signature holds the named regular
 *  expressions a rule refers to as `@name` (the grammar's `escapes`), which is
 *  where a regex belongs; a `cases` key of the same spelling wants an array of
 *  keywords instead. */
export interface MonarchLanguage {
  tokenPostfix: string;
  tokenizer: Record<string, MonarchRule[]>;
  keywords?: string[];
  [named: string]: unknown;
}

/** The editor's language configuration: brackets, quotes, comments. */
export interface LanguageConfiguration {
  brackets?: Array<[string, string]>;
  autoClosingPairs?: Array<{ open: string; close: string; notIn?: string[] }>;
  surroundingPairs?: Array<{ open: string; close: string }>;
  comments?: { lineComment?: string; blockComment?: [string, string] };
}

/** A language this app registers, with the grammar that colours it. */
export interface AppGrammar {
  id: string;
  extensions: string[];
  aliases: string[];
  conf: LanguageConfiguration;
  monarch: MonarchLanguage;
}

/**
 * JSON, `jsonc` and JSONL.
 *
 * The one hard part of a JSON grammar is the difference between a key and a
 * value, and Monarch decides it on the line it is reading: a string is a key
 * when the next quote on the line is followed by a colon. That is the whole
 * rule, and it is the rule that makes a key the property rose and a value the
 * string green — the split the read view draws. A key and its value on one
 * line, the ordinary shape of the format, always reads correctly; a string
 * that runs off the line falls back to the value ink, which is what a broken
 * line deserves.
 *
 * The `jsonc` comments are there because this app reads a lot of them
 * (`tsconfig.json`, the editors' `settings.json`), and Prism's `json` grammar
 * colours them too.
 */
const jsonGrammar: AppGrammar = {
  id: "json",
  extensions: [".json", ".jsonc", ".jsonl", ".json5", ".map", ".ndjson"],
  aliases: ["JSON", "jsonc", "JSON5"],
  conf: {
    brackets: [
      ["{", "}"],
      ["[", "]"],
    ],
    autoClosingPairs: [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "\"", close: "\"", notIn: ["string"] },
    ],
    surroundingPairs: [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "\"", close: "\"" },
    ],
    comments: { lineComment: "//", blockComment: ["/*", "*/"] },
  },
  monarch: {
    tokenPostfix: ".json",
    escapes: /\\(?:[bfnrtv"\\/]|u[0-9A-Fa-f]{4})/,
    tokenizer: {
      root: [
        [/\s+/, ""],
        [/\/\/.*$/, "comment"],
        [/\/\*/, "comment", "@comment"],
        [/-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/, "number"],
        [/\b(?:true|false|null)\b/, "constant.language"],
        /** A key and the colon after it, in one rule and two groups.
         *
         * The obvious shape is a lookahead: is a `":"` ahead of this quote? A
         * Monarch `cases` guard cannot ask that — `"@name"` resolves to a
         * **keyword list** tested against the matched text, and passing a RegExp
         * makes `setMonarchTokensProvider` throw, which leaves the language
         * painting in the default ink. Matching the key whole is both legal and
         * shorter. The two groups get their own scopes: an array action is one
         * action per capture group. */
        [/("(?:\\.|[^"\\])*")(\s*:)/, ["property", "delimiter"]],
        [/"/, "string.quote", "@valueString"],
        [/[{}[\]]/, "delimiter.bracket"],
        [/[:,]/, "delimiter"],
        // Anything else stays the document's ink: the read view colours no bare
        // word of a JSON file either, and an "invalid" red would shout at a
        // file that is only being written.
        [/[^\s{},:[\]"]+/, ""],
      ],
      valueString: [
        [/[^\\"]+/, "string"],
        [/@escapes/, "string.escape"],
        [/\\./, "string.escape"],
        [/"/, "string.quote", "@pop"],
        [/$/, { token: "@rematch", next: "@pop" }],
      ],
      comment: [
        [/[^*]+/, "comment"],
        [/\*\//, "comment", "@pop"],
        [/\*/, "comment"],
      ],
    },
  },
};

/**
 * A patch.
 *
 * Prism's `diff` grammar colours an added line in the palette's inserted green,
 * a removed line in its deleted red, and leaves everything else the document's
 * ink — the file header, the `@@` ranges, the context. That is the picture, and
 * the grammar reproduces it and nothing more. The `diff --git` line is the one
 * exception Prism makes (its `diff` token is aliased to bold, so the read view
 * paints it in the keyword); the header line joins it, and a person scanning a
 * patch reads the header as the file it names.
 */
const diffGrammar: AppGrammar = {
  id: "diff",
  extensions: [".diff", ".patch", ".rej"],
  aliases: ["Diff", "PATCH"],
  conf: {
    comments: { blockComment: ["/*", "*/"] },
  },
  monarch: {
    tokenPostfix: ".diff",
    tokenizer: {
      root: [
        [/^(?:diff --git|index |similarity |new file|deleted file|renamed|copied|old mode|new mode|deleted mode|merge: ).*$/, "keyword"],
        [/^(?:---|\+\+\+)[^-*].*$/, ""],
        [/^\+.*$/, "inserted"],
        [/^-.*$/, "deleted"],
        [/^!.*$/, "changed"],
        [/^[ *].*$/, ""],
        [/.*/, ""],
      ],
    },
  },
};

/**
 * A Makefile.
 *
 * Prism's grammar colours the comment, the string, the `$(...)` reference, the
 * shell function inside one (`$(shell …)`, `$(patsubst …)`), the special targets
 * (`.PHONY`) and the directives (`include`, `ifdef`, `define`). A target name
 * and a recipe body stay the document's ink, so the grammar keeps them there.
 */
const makefileKeywords = [
  "define", "endef", "ifdef", "ifndef", "ifeq", "ifneq", "else", "endif",
  "include", "-include", "sinclude", "export", "unexport", "override", "private",
  "vpath", "undefine", "endef",
];

const makefileFunctions = [
  "abspath", "addprefix", "addsuffix", "and", "basename", "call", "dir", "each",
  "error", "eval", "file", "filter", "filter-out", "findstring", "firstword",
  "flavor", "foreach", "guile", "if", "info", "join", "lastword", "let", "mktemp",
  "notdir", "or", "origin", "patsubst", "realpath", "shell", "sort", "subst",
  "suffix", "value", "warning", "wildcard", "word", "wordlist", "words",
];

const makefileBuiltins = [
  ".PHONY", ".SUFFIXES", ".DEFAULT", ".PRECIOUS", ".INTERMEDIATE", ".SECONDARY",
  ".SECONDEXPANSION", ".DELETE_ON_ERROR", ".IGNORE", ".LOW_RESOLUTION_TIME",
  ".SILENT", ".EXPORT_ALL_VARIABLES", ".NOTPARALLEL", ".ONESHELL", ".POSIX",
];

const makefileGrammar: AppGrammar = {
  id: "makefile",
  extensions: [".mk", ".mak", ".make"],
  aliases: ["Makefile", "make", "BSD Makefile", "GNU Makefile"],
  conf: {
    comments: { lineComment: "#" },
  },
  monarch: {
    tokenPostfix: ".makefile",
    keywords: makefileKeywords,
    functions: makefileFunctions,
    builtins: makefileBuiltins,
    tokenizer: {
      root: [
        [/#.*$/, "comment"],
        [/^[\t].*$/, ""],
        [/\$[({]/, { token: "variable", next: "@variable" }],
        [/@(?:[\w.-]+|\()/, "type"],
        [/\b(?:if|else|endif|define|endef|export|unexport|override|private|vpath|include|sinclude|undefine)\b/, "keyword"],
        [/"/, { token: "string.quote", next: "@dquote" }],
        [/'/, { token: "string.quote", next: "@squote" }],
        [/[=?:!]=/, "keyword.operator"],
        [/[;|]/, "keyword.operator"],
        [/[:()]/, "delimiter"],
        [/[^\t#=:!'"$|();]+/, ""],
      ],
      /** Inside `$( … )`: a known function in the function amber, everything
       *  else a reference in the document's ink. `identifier` is Monaco's scope
       *  for a function name, and the palette paints it in the function amber. */
      variable: [
        [/\w[\w.-]*/, {
          cases: {
            "@functions": "identifier",
            "@default": "variable",
          },
        }],
        [/\$\{/, "variable", "@push"],
        [/[)}]/, "variable", "@pop"],
        [/[^\s)}$]+/, "variable"],
        [/\s+/, "variable"],
        [/$/, { token: "@rematch", next: "@popall" }],
      ],
      dquote: [
        [/[^\\"]+/, "string"],
        [/\\./, "string"],
        [/"/, "string.quote", "@pop"],
        [/$/, { token: "@rematch", next: "@pop" }],
      ],
      squote: [
        [/[^\\']+/, "string"],
        [/\\./, "string"],
        [/'/, "string.quote", "@pop"],
        [/$/, { token: "@rematch", next: "@pop" }],
      ],
    },
  },
};

/**
 * Erlang.
 *
 * Prism's grammar is the picture: comments, strings, `true`/`false` in the
 * constant, keywords in the keyword orange, a call in the function amber,
 * a variable and an atom in the document's ink.
 */
const erlangGrammar: AppGrammar = {
  id: "erlang",
  extensions: [".erl", ".hrl", ".escript", ".es", ".esrc"],
  aliases: ["Erlang", "erlang"],
  conf: {
    brackets: [
      ["{", "}"],
      ["[", "]"],
      ["(", ")"],
    ],
    autoClosingPairs: [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "(", close: ")" },
      { open: "\"", close: "\"", notIn: ["string"] },
    ],
    surroundingPairs: [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "(", close: ")" },
      { open: "\"", close: "\"" },
    ],
    comments: { lineComment: "%" },
  },
  monarch: {
    tokenPostfix: ".erlang",
    keywords: [
      "after", "and", "andalso", "band", "begin", "bnot", "bor", "bsl", "bsr",
      "bxor", "case", "catch", "cond", "div", "end", "fun", "if", "let", "not",
      "of", "or", "orelse", "query", "receive", "rem", "try", "when", "xor",
      "behaviour", "behavior", "module", "export", "import", "spec", "callback",
      "define", "include", "include_lib", "record", "type", "opaque", "ifdef",
      "ifndef", "endif", "elif", "else", "author", "copyright", "mod", "doc",
    ],
    tokenizer: {
      root: [
        [/%.*$/, "comment"],
        [/"(?:[^"\\]|\\.)*"/, "string"],
        [/'(?:[^'\\]|\\.)*'/, "variable"],
        [/\b(?:true|false)\b/, "constant.language"],
        [/\b\d[\d_]*(?:\.[\d_]+)?(?:[eE][-+]?\d+)?\b/, "number"],
        [/[A-Z_][A-Za-z0-9_@]*/, "variable"],
        [/[a-z][A-Za-z0-9_@]*(?=\()/, "identifier"],
        [/[a-z][A-Za-z0-9_@]*/, {
          cases: {
            "@keywords": "keyword",
            "@default": "",
          },
        }],
        [/[ \t\r\n]+/, ""],
        [/[{}()\[\]|]/, "delimiter"],
        [/[,:;.]/, "delimiter"],
        [/[-+*/<>=!&^?%]+/, "keyword.operator"],
      ],
    },
  },
};

/**
 * Groovy (and the Gradle files built on it).
 *
 * Prism's grammar: comments, the four string forms, a `@Decorator`, a `PascalCase`
 * class in the type blue, a call in the function amber, keywords, booleans,
 * numbers. The string forms are what a Gradle file is mostly made of.
 */
const groovyGrammar: AppGrammar = {
  id: "groovy",
  extensions: [".groovy", ".gradle", ".gvy", ".gy", ".gsh"],
  aliases: ["Groovy", "groovy", "Gradle"],
  conf: {
    brackets: [
      ["{", "}"],
      ["[", "]"],
      ["(", ")"],
    ],
    autoClosingPairs: [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "(", close: ")" },
      { open: "\"", close: "\"", notIn: ["string"] },
      { open: "'", close: "'", notIn: ["string"] },
    ],
    surroundingPairs: [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "(", close: ")" },
      { open: "\"", close: "\"" },
      { open: "'", close: "'" },
    ],
    comments: { lineComment: "//", blockComment: ["/*", "*/"] },
  },
  monarch: {
    tokenPostfix: ".groovy",
    keywords: [
      "abstract", "as", "assert", "asserts", "boolean", "break", "byte", "case",
      "catch", "char", "class", "const", "continue", "def", "default", "do",
      "double", "else", "enum", "extends", "final", "finally", "float", "for",
      "goto", "if", "implements", "import", "in", "instanceof", "int",
      "interface", "long", "native", "new", "package", "private", "protected",
      "public", "return", "short", "static", "strictfp", "super", "switch",
      "synchronized", "this", "thread", "throw", "throws", "trait", "transient",
      "try", "void", "volatile", "while",
    ],
    tokenizer: {
      root: [
        [/\/\/\/.*$/, "comment"],
        [/\/\/.*$/, "comment"],
        [/#.*$/, "comment"],
        [/\/\*/, "comment", "@blockComment"],
        [/"""/, "string.quote", "@tripleDouble"],
        [/'''/, "string.quote", "@tripleSingle"],
        [/"/, { token: "string.quote", bracket: "@open", next: "@dquote" }],
        [/'/, { token: "string.quote", bracket: "@open", next: "@squote" }],
        [/@\w+/, "annotation"],
        [/\b(?:true|false|null)\b/, "constant.language"],
        [/\b\d[\d_]*(?:\.\d+)?(?:[eE][-+]?\d+)?[lLfFdD]?\b/, "number"],
        [/\$[A-Za-z_][\w]*/, "variable"],
        [/\b[A-Z][A-Za-z0-9_]*\b/, "type"],
        [/\b[a-z_][\w]*(?=\s*\()/, "identifier"],
        [/\b[a-z_][\w]*\b/, {
          cases: {
            "@keywords": "keyword",
            "@default": "",
          },
        }],
        [/[ \t\r\n]+/, ""],
        [/[{}()[\]]/, "delimiter"],
        [/[;,.:]/, "delimiter"],
        [/[-+*/%=<>!&|^~?]+/, "keyword.operator"],
      ],
      blockComment: [
        [/[^*]+/, "comment"],
        [/\*\//, "comment", "@pop"],
        [/\*/, "comment"],
      ],
      tripleDouble: [
        [/[^\\"\$]+/, "string"],
        [/\\./, "string"],
        [/"""/, "string.quote", "@pop"],
      ],
      tripleSingle: [
        [/[^']+/, "string"],
        [/'''/, "string.quote", "@pop"],
      ],
      dquote: [
        [/[^\\"]+/, "string"],
        [/\\./, "string"],
        [/"/, { token: "string.quote", bracket: "@close", next: "@pop" }],
        [/$/, { token: "@rematch", next: "@pop" }],
      ],
      squote: [
        [/[^\\']+/, "string"],
        [/\\./, "string"],
        [/'/, { token: "string.quote", bracket: "@close", next: "@pop" }],
        [/$/, { token: "@rematch", next: "@pop" }],
      ],
    },
  },
};

/**
 * Vim script.
 *
 * Prism's grammar: a `" comment`, a string, a command in the keyword, a
 * `s:`/`g:`/`a:` scope reference in the type blue, a number. The files this app
 * opens are `.vimrc` and plugin files, and a comment out of the ink is the
 * difference between reading one and scanning one.
 */
const vimGrammar: AppGrammar = {
  id: "vim",
  extensions: [".vim", ".vimrc", ".gvimrc", ".exrc"],
  aliases: ["Vim", "vim"],
  conf: {
    comments: { lineComment: "\"" },
  },
  monarch: {
    tokenPostfix: ".vim",
    keywords: [
      "autocmd", "augroup", "function", "endfunction", "endfun", "if", "else",
      "elseif", "endif", "while", "endwhile", "for", "endfor", "in", "continue",
      "break", "return", "finish", "let", "unlet", "const", "set", "setlocal",
      "setglobal", "setterm", "syntax", "highlight", "hi", "match", "source",
      "runtime", "plugin", "packadd", "filetype", "map", "noremap", "nnoremap",
      "vnoremap", "inoremap", "cnoremap", "onoremap", "xnoremap", "imap", "nmap",
      "vmap", "cmap", "command", "com", "echo", "echom", "echohl", "execute",
      "normal", "redraw", "silent", "try", "catch", "finally", "endtry",
      "throw", "call", "delfunction", "delcommand", "au", "python", "python3",
      "perl", "lua", "tcl", "ruby",
    ],
    tokenizer: {
      root: [
        [/".*$/, "comment"],
        [/"(?:[^"\\]|\\.)*"/, "string"],
        [/'(?:[^'])*'/, "string"],
        [/\b\d[\d_]*(?:\.\d+)?\b/, "number"],
        [/\b[sgtabvwol]:[\w]+/, "type"],
        [/<[A-Za-z0-9_-]+>/, "type"],
        [/\b(?:true|false)\b/, "constant.language"],
        [/[A-Za-z_][\w-]*(?=\()/, "identifier"],
        [/[A-Za-z_][\w-]*/, {
          cases: {
            "@keywords": "keyword",
            "@default": "",
          },
        }],
        [/[ \t\r\n]+/, ""],
        [/[{}()[\]]/, "delimiter"],
        [/[,.:]/, "delimiter"],
        [/[-+*/%=<>!&|~]+/, "keyword.operator"],
      ],
    },
  },
};

/** Every language this app registers, keyed by the id `lib/editor/language.ts`
 *  answers with. The key and the grammar's id are the same string; the test
 *  checks it, because Monaco looks a grammar up by id. */
export const APP_GRAMMARS: Record<string, AppGrammar> = {
  json: jsonGrammar,
  diff: diffGrammar,
  makefile: makefileGrammar,
  erlang: erlangGrammar,
  groovy: groovyGrammar,
  vim: vimGrammar,
};

export function appGrammarFor(language: string): AppGrammar | null {
  return APP_GRAMMARS[language] ?? null;
}

/** The `monaco.languages` surface a grammar is registered with. Typed here so
 *  this module loads in plain Node (the test runs it there); Monaco's own types
 *  are wider, and `components/CodeEditor.tsx` hands over the real namespace. */
export interface LanguagesRegistry {
  register(language: { id: string; extensions?: string[]; aliases?: string[] }): void;
  setLanguageConfiguration(languageId: string, options: LanguageConfiguration): void;
  setMonarchTokensProvider(languageId: string, language: MonarchLanguage): void;
}

/**
 * Teach Monaco one language.
 *
 * Registering is three calls, and all three are needed: the language must exist
 * before a model can carry its id, the configuration is what makes the brackets
 * and quotes behave, and the Monarch provider is the colouring. Monaco keeps the
 * registrations for the page, so this runs once per id — `components/CodeEditor.tsx`
 * guards the call, and a language opened twice registers once.
 */
export function registerAppGrammar(languages: LanguagesRegistry, grammar: AppGrammar): void {
  languages.register({ id: grammar.id, extensions: grammar.extensions, aliases: grammar.aliases });
  languages.setLanguageConfiguration(grammar.id, grammar.conf);
  languages.setMonarchTokensProvider(grammar.id, grammar.monarch);
}
