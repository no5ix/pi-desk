/**
 * The page's **one** Monaco entry: the editor API and every editor contribution,
 * out of a single module graph.
 *
 * Monaco's own `edcore.main` is that entry: it imports `editor.all.js` (the
 * contributions) and re-exports `editor.api.js` (the API the app calls), so the two
 * halves are loaded as one graph and share one copy of
 * `vs/platform/instantiation/common/instantiation.js`.
 *
 * That sharing is the whole point. Every editor contribution Monaco ships registers
 * its own service with `registerSingleton` — `ICodeLensCache` in
 * `contrib/codelens/browser/codeLensCache.js`, `IInlayHintsCache` in
 * `contrib/inlayHints/browser/inlayHintsController.js`, `ISuggestMemories`, the
 * action widget, the tree-view drag service — and the decorators those calls mint
 * are identity-keyed: the service is found in *the registry of the copy that
 * registered it*. When a page loads the API and the contributions as two independent
 * dynamic entries, `import("…/editor.api")` and `import("…/editor.all")`, they are
 * two chunk groups, and a bundler that instantiates a shared module once per chunk
 * group ends up with two `instantiation` registries. The registrations land in one
 * and `editor.create()` reads the other, and Monaco answers, for every contribution
 * family at once:
 *
 *   [createInstance] CodeLensContribution depends on UNKNOWN service ICodeLensCache.
 *
 * The contributions exist, the classes exist, and no service is missing — the page
 * is the thing that is split. That is the failure `lib/editor/start-failure.ts`
 * classifies, and the row it paints is the app admitting it cannot repair a module
 * graph. So the app stops creating the shape: one entry, one graph, and the split
 * has no route left through the app's own code.
 *
 * One rule follows for everyone: **no module in this app imports
 * `monaco-editor/esm/vs/editor/editor.api` (or `editor.all`) as a dynamic entry.**
 * `MonacoDiffView` used to carry its own copy of this loader, and the pair was the
 * second route; both now go through here. Language tokenizers
 * (`esm/vs/basic-languages/*`) stay lazy on purpose — a tokenizer loaded through a
 * second copy paints a file in the editor's default ink, it does not take the editor
 * down — and the bundle budget in `scripts/monaco-bundle-size.mjs` is the reason
 * the language set is not folded in here.
 */
export * from "monaco-editor/esm/vs/editor/edcore.main";
