import { build } from "esbuild";

/**
 * What the editor costs to load, in the browser's own units.
 *
 * `npm run bench:editor` prints the size of Monaco in the shapes this panel
 * actually imports: the editor core, its contributions, the languages. The
 * numbers are the bundle's own bytes (minified, unbrotted) from esbuild's
 * metafile, which is what the browser parses before the first caret appears.
 *
 * It is a measurement, not an assertion: the numbers move with the Monaco
 * version, and the point is to be able to say what a change to the editor's
 * import set did.
 */
const CORE = "monaco-editor/esm/vs/editor/editor.api";
const EDITOR_ALL = "monaco-editor/esm/vs/editor/editor.all";
const ALL_BASIC_LANGUAGES = "monaco-editor/esm/vs/basic-languages/monaco.contribution";

const SHAPES = [
  { label: "editor core only", imports: [CORE] },
  { label: "+ editor.all (find, folding, suggest)", imports: [CORE, EDITOR_ALL] },
  { label: "+ every basic language", imports: [CORE, EDITOR_ALL, ALL_BASIC_LANGUAGES] },
  { label: "core + one language (typescript)", imports: [CORE, "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution"] },
  { label: "core + one language (python)", imports: [CORE, "monaco-editor/esm/vs/basic-languages/python/python.contribution"] },
  { label: "core + editor.all + one language (typescript)", imports: [CORE, EDITOR_ALL, "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution"] },
];

async function bytesOf(imports, label) {
  const result = await build({
    stdin: {
      contents: imports.map((specifier) => `import "${specifier}";`).join("\n"),
      resolveDir: process.cwd(),
      loader: "js",
      sourcefile: `${label}.js`,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    minify: true,
    metafile: true,
    logLevel: "silent",
    // Monaco's ESM imports its stylesheets; the measure is the JavaScript, and
    // the `empty` loader keeps the graph intact without emitting CSS.
    loader: { ".css": "empty", ".ttf": "empty", ".svg": "empty" },
    external: ["react", "react-dom"],
  });
  const outputs = Object.values(result.metafile.outputs);
  const js = outputs.find((output) => output.bytes > 0) ?? { bytes: 0 };
  return js.bytes;
}

const kb = (bytes) => (bytes / 1024).toFixed(0).padStart(7);
const measured = [];
for (const shape of SHAPES) {
  const bytes = await bytesOf(shape.imports, shape.label.replace(/\W+/g, "-"));
  measured.push({ label: shape.label, bytes });
  console.log(`${kb(bytes)} KB  ${shape.label}`);
}

const withAll = measured.find((row) => row.label === "+ every basic languages")?.bytes ?? 0;
const oneLanguage = measured.find((row) => row.label.startsWith("core + editor.all + one language"))?.bytes ?? 0;
console.log("");
console.log(`one language instead of all of them: ${(withAll - oneLanguage) / 1024 >= 1
  ? `-${((withAll - oneLanguage) / 1024).toFixed(0)} KB`
  : "+0 KB"} on the editor's first paint`);
