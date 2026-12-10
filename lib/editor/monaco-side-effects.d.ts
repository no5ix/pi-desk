/**
 * Monaco's side-effect modules have no type entry of their own — importing them
 * is the whole point (the editor contributions, the basic-language tokenizers),
 * and there is nothing to import *from* them. Declared here so the import in
 * `CodeEditor.tsx` typechecks without an `any` widening.
 */
declare module "monaco-editor/esm/vs/editor/editor.all";
declare module "monaco-editor/esm/vs/basic-languages/monaco.contribution";

/**
 * Monaco's core entry, the one `lib/editor/monaco-entry.ts` re-exports.
 *
 * It ships no type file of its own (`editor.api.d.ts` sits beside `editor.api.js`
 * and `edcore.main.js` has no twin), and unlike the side-effect modules above it
 * **is** the API surface, so its types are declared as exactly what it is: the API,
 * re-exported. Declaring it bare would type the app's one Monaco entry as `any`.
 */
declare module "monaco-editor/esm/vs/editor/edcore.main" {
  export * from "monaco-editor/esm/vs/editor/editor.api";
}
