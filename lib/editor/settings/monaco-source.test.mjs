import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/**
 * The generated layer is the whole reason this feature can exist without lying.
 *
 * Every option id, every command label, every default chord and every key code
 * the Editor settings speak is read out of the Monaco that is installed, by
 * `scripts/generate-monaco-keys.mjs`. A list written by hand would drift the
 * moment Monaco moved a key, and the page would keep offering settings the
 * editor does not have — the failure mode this file exists to prevent.
 *
 * So the assertions are about the seam, not the count:
 *  - the file says the version that is installed (a bump that forgot to
 *    regenerate is a visible failure, not a quietly stale page);
 *  - nothing in the shipped data names something Monaco does not name;
 *  - the catalog only asks Monaco about ids Monaco documents.
 */

const require = createRequire(import.meta.url);
const installedMonacoVersion = require("monaco-editor/package.json").version;

async function load() {
  const generated = await import("./monaco-generated.ts");
  const catalog = await import("./catalog.ts");
  const keys = await import("./keys.ts");
  return { generated, catalog, keys };
}

test("the generated data names the Monaco that is installed", async () => {
  const { generated } = await load();
  assert.equal(
    generated.MONACO_VERSION,
    installedMonacoVersion,
    `monaco-generated.ts was produced from Monaco ${generated.MONACO_VERSION}, but ${installedMonacoVersion} is installed. Run \`node scripts/generate-monaco-keys.mjs\`.`,
  );
});

test("every option the catalog offers is an option the installed Monaco documents", async () => {
  const { generated, catalog } = await load();
  const documented = new Set(generated.MONACO_OPTION_SCHEMA.map((schema) => schema.id));
  assert.ok(documented.size > 200, `the scan found only ${documented.size} documented options — the schema file moved?`);

  const invented = catalog.EDITOR_SETTINGS.filter((row) => !documented.has(row.id));
  assert.deepEqual(
    invented.map((row) => row.id),
    [],
    `the catalog offers ids Monaco does not document: ${invented.map((row) => row.id).join(", ")}`,
  );

  // The declared rows are the ones whose list Monaco types as a union; they name a
  // documented id too, and say which list they declare, so a reader can check them.
  for (const row of catalog.EDITOR_SETTINGS.filter((setting) => setting.optionSource === "declared")) {
    assert.ok(documented.has(row.id), `${row.id} is not documented by Monaco`);
    assert.ok(row.options.length > 0, `${row.id} declares no values`);
  }
});

test("what the page hands Monaco is a value that enum allows", async () => {
  const { generated, catalog } = await load();
  const schemaOf = new Map(generated.MONACO_OPTION_SCHEMA.map((schema) => [schema.id, schema]));
  const refused = [];
  for (const row of catalog.EDITOR_SETTINGS) {
    const schema = schemaOf.get(row.id);
    if (!schema?.enum) continue;
    const allowed = new Set(schema.enum);
    for (const value of [row.default, ...row.options]) {
      if (value === null || value === undefined) continue;
      // What the app stores is not always what Monaco is handed: a `boolean |
      // "active"` option is stored as the word and converted on the way out, so the
      // check goes through the same writer the editors use.
      const sent = catalog.monacoOptionsOf({ [row.id]: value })[row.monaco[0]];
      const leaf = row.monaco.slice(1).reduce((node, part) => (node == null ? undefined : node[part]), sent);
      if (!allowed.has(leaf)) refused.push(`${row.id}=${String(value)} -> ${JSON.stringify(leaf)}`);
    }
  }
  // `multiCursorModifier: "altKey"` is the classic case: Monaco's own default is not
  // in its own enum, so the app ships no default at all and lets Monaco decide.
  assert.deepEqual(refused, [], `values this Monaco's schema refuses: ${refused.join(", ")}`);
});

test("the key code table is one table: every code has a name and a user label", async () => {
  const { generated } = await load();
  const codes = Object.values(generated.KEYCODE_BY_NAME);
  assert.ok(codes.length > 100, `only ${codes.length} key codes were scanned`);
  for (const code of codes) {
    assert.ok(generated.KEYCODE_NAME[code], `code ${code} has no name`);
    assert.ok(generated.KEYCODE_USER_LABEL[code], `code ${code} has no user label`);
  }
  // A code Monaco names twice (an alias) is fine; a user label pointing at a code
  // Monaco does not have is not.
  const known = new Set(codes);
  for (const code of Object.keys(generated.KEYCODE_USER_LABEL)) assert.ok(known.has(Number(code)), `label for unknown code ${code}`);
});

test("every default chord the page shows decodes back to words", async () => {
  const { generated, keys } = await load();
  assert.ok(generated.MONACO_DEFAULT_KEYBINDINGS.length > 150, "the default scan found almost nothing");
  const undecodable = generated.MONACO_DEFAULT_KEYBINDINGS.filter((rule) => keys.chordOf(rule.keybinding) === null);
  assert.deepEqual(
    undecodable.map((rule) => `${rule.command}:${rule.keybinding}`),
    [],
    "the codec cannot name a key code Monaco's defaults use — the codec is behind Monaco",
  );
});

test("a command is either on the keyboard by default or is named as having no chord", async () => {
  const { generated, keys } = await load();
  const withDefaults = new Set(generated.MONACO_DEFAULT_KEYBINDINGS.map((rule) => rule.command));
  const namedUnbound = new Set(generated.MONACO_COMMANDS_WITHOUT_DEFAULT_CHORD);
  const orphans = Object.keys(generated.MONACO_ACTION_LABELS).filter(
    (id) => !withDefaults.has(id) && !namedUnbound.has(id),
  );
  assert.deepEqual(orphans, [], `commands with no default and no "no chord" record: ${orphans.join(", ")}`);
  // The map the keyboard page reads is built from the same rules, and a command with
  // no rule must be absent from it (an empty list would print "no key" for a command
  // that does have one).
  for (const [id, rules] of keys.MONACO_DEFAULT_CHORDS) assert.ok(rules.length > 0, `${id} is in the chord map with no chord`);

  // Every command that owns a default chord is in the list the page shows. The
  // editor's navigation primitives (`cursorLeft`, `cursorWordLeftSelect`,
  // `cancelSelection`) are registered with a constant id and no title of their own;
  // dropping them would hide 67 commands and the chords a reader most often collides
  // with, so their titles are spelled from the id and they are listed.
  const unlabeled = generated.MONACO_DEFAULT_KEYBINDINGS
    .map((rule) => rule.command)
    .filter((id) => !Object.hasOwn(generated.MONACO_ACTION_LABELS, id));
  assert.deepEqual([...new Set(unlabeled)], [], "a command owns a chord the page cannot name");
});

test("the default table repeats no rule, and lends no command a neighbour's chord", async () => {
  const { generated } = await load();
  const rules = generated.MONACO_DEFAULT_KEYBINDINGS;

  // One row per rule. The scan used to read a fixed number of characters after each
  // `id: '…'`, so a registration's window reached into the *next* one's `kbOpts` and
  // emitted a chord for a command that never asked for it — `cancelSelection` landed
  // on `escape` twice, and the Keyboard Shortcuts page rendered two React children
  // with one key.
  const seen = new Set();
  for (const rule of rules) {
    const signature = `${rule.command}|${rule.keybinding}|${rule.kind}|${rule.platform}|${rule.when}`;
    assert.ok(!seen.has(signature), `the table lists ${signature} twice — two rows for one rule`);
    seen.add(signature);
  }

  const chordsOf = (id) => new Set(rules.filter((rule) => rule.command === id).map((rule) => rule.chord));
  // Each chord here belongs to the command named, and each chord named absent is a
  // neighbour's. `undo` ships `mod+z`; `mod+y` is redo's, and the window put it on
  // undo's row. `shift+down` is cursorDownSelect's, never cursorDown's.
  assert.deepEqual([...chordsOf("undo")].sort(), ["mod+z"], "undo ships one chord; the rest are its neighbours'");
  assert.ok(!chordsOf("cursorDown").has("shift+down"), "cursorDown does not answer shift+down");
  assert.deepEqual(
    [...chordsOf("cancelSelection")].sort(),
    ["escape", "shift+escape"],
    "cancelSelection's own primary and secondary chords are both listed — the secondary is the last property of its block, and a scan that needs a trailing comma loses it",
  );

  // A command registered with no keybinding at all has no row: the old window invented
  // chords for the core navigation primitives, which ship with none.
  for (const id of ["cursorWordAccessibilityLeft", "cursorWordStartRight", "editor.action.goToSelectionAnchor"]) {
    assert.ok(
      !rules.some((rule) => rule.command === id),
      `${id} registers no keybinding, so it must not own a row`,
    );
  }

  // Not every object with an `id` is a command: the configuration registry registers
  // `{ id: 'editor', title: nls.localize(…, "Editor") }`, and reading its title as an
  // action label put a command named "editor" on the keyboard page.
  assert.ok(
    !Object.hasOwn(generated.MONACO_ACTION_LABELS, "editor"),
    "a configuration registration is not a command",
  );
});

test("the generator's scan reads the installed sources, not a copy", () => {
  const script = readFileSync(new URL("../../../scripts/generate-monaco-keys.mjs", import.meta.url), "utf8");
  assert.match(script, /monaco-editor/, "the generator must read the installed monaco-editor package");
  assert.match(script, /MONACO_VERSION/, "the generator must emit the version it read");
});
