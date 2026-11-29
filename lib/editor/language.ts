import { getFileExt } from "../file-types.ts";

/**
 * Extension → the Monaco / TextMate language identifier. Deliberately short:
 * every language Monaco ships works from its own id, and an unknown extension
 * falls back to plaintext, which still gives the editor's editing features and
 * the theme's default colours.
 *
 * Two kinds of value sit here, and the split matters for colouring (see
 * `lib/editor/app-grammars.ts`): an id Monaco tokenizes itself, and an id the
 * app tokenizes — `json`, `diff`, `makefile`, `erlang`, `groovy`, `vim`. An id
 * in neither set is drawn in the editor's default ink while the `Source` panel
 * of the same file is coloured, because the read route highlights more
 * extensions than this map names (`zig`, `nix`, `haskell`, `ocaml`, `latex`,
 * `m`). Every id here is one of the two sets: the test that reads this file
 * fails when an id joins neither.
 */
const EXTENSION_LANGUAGES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  jsonl: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  vue: "html",
  svelte: "html",
  astro: "html",
  xml: "xml",
  svg: "xml",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  py: "python",
  pyi: "python",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ps1: "powershell",
  psm1: "powershell",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  properties: "ini",
  sql: "sql",
  graphql: "graphql",
  proto: "protobuf",
  tf: "hcl",
  hcl: "hcl",
  bat: "bat",
  cmd: "bat",
  mm: "objective-c",
  lua: "lua",
  r: "r",
  dart: "dart",
  dockerfile: "dockerfile",
  mk: "makefile",
  makefile: "makefile",
  diff: "diff",
  patch: "diff",
  pl: "perl",
  gradle: "groovy",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  hrl: "erlang",
  clj: "clojure",
  scala: "scala",
  groovy: "groovy",
  vim: "vim",
  lua_: "lua",
};

const FILENAME_LANGUAGES: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  "vimrc": "vim",
  ".vimrc": "vim",
  ".gvimrc": "vim",
  ".exrc": "vim",
  "gitignore": "ini",
  "gitattributes": "ini",
  ".gitignore": "ini",
  ".gitattributes": "ini",
  ".env": "ini",
  "agents.md": "markdown",
  "readme": "markdown",
  "license": "markdown",
};

export function languageForPath(filePath: string): string {
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  const lower = base.toLowerCase();
  const fromName = FILENAME_LANGUAGES[lower];
  if (fromName) return fromName;
  const ext = getFileExt(filePath).toLowerCase();
  if (ext === "containerfile") return "dockerfile";
  return EXTENSION_LANGUAGES[ext] ?? "plaintext";
}

/** Files the editor may open for writing. Binary and document formats keep the
 *  existing read-only viewers, so the list is "text the read endpoint returns". */
const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff", "avif", "heic", "heif",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
  "mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "mp4", "webm", "mov", "avi", "mkv",
  "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar", "war", "dmg", "iso",
  "woff", "woff2", "ttf", "otf", "eot",
  "so", "dylib", "dll", "exe", "bin", "o", "a", "class", "pyc", "pyo", "wasm",
  "db", "sqlite", "sqlite3", "pack", "idx",
]);

export function isEditableExtension(filePath: string): boolean {
  const ext = getFileExt(filePath).toLowerCase();
  if (!ext) return true; // An extensionless file (Makefile, LICENSE, CHANGELOG) is text.
  return !BINARY_EXTENSIONS.has(ext);
}
