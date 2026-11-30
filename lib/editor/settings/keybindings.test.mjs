import assert from "node:assert/strict";
import test from "node:test";

/**
 * The keyboard record: VS Code's model, Monaco's resolver.
 *
 * The page speaks VS Code's language (`key`, `command`, `when`, `args`, and the
 * `-command` unbind), because that is what a reader copies in from the
 * documentation, and what a keybindings.json they already have contains. The
 * assertions that matter are the ones about the resolver's reality:
 *
 *  - an unbind is a rule *at a chord*, not a `key: null` at the command: a command
 *    with two default chords (`cancelSelection`: `escape`, and the secondary
 *    `shift+escape`) must be able to lose exactly one;
 *  - a rebind is a dynamic rule at weight 1000, so it wins over Monaco's built-ins,
 *    and the page shows the built-in it took over;
 *  - Pi Desk's own commands and the Markdown commands carry their chords on their
 *    registrations, so the record must not also emit rules for them: two rules of
 *    equal weight on one key make the winner the mount order;
 *  - a conflict between the *user's* shortcuts is news; Monaco's own multi-command
 *    keys are not;
 *  - a row is one live binding, so the rules that collapse onto one binding — a Mac
 *    rule beside the rule for every platform — are one row, with one key.
 */

function installBrowser() {
  const store = new Map();
  const handlers = new Map();
  const window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: (key) => { store.delete(key); },
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const document = {
    addEventListener: (type, handler) => { handlers.set(type, handler); },
    removeEventListener: (type) => { handlers.delete(type); },
    dispatchEvent: (event) => {
      const handler = handlers.get(event.type);
      if (handler) handler(event);
      return true;
    },
  };
  globalThis.window = window;
  globalThis.localStorage = window.localStorage;
  globalThis.document = document;
  globalThis.CustomEvent = class {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  return {
    store,
    restore() {
      delete globalThis.window;
      delete globalThis.localStorage;
      delete globalThis.document;
      delete globalThis.CustomEvent;
    },
  };
}

async function load() {
  return import("./keybindings.ts");
}

test("the record is VS Code's shape, read from both forms it arrives in", async () => {
  const browser = installBrowser();
  try {
    const { parseKeybindings, readKeybindings, writeKeybindings } = await load();

    const array = parseKeybindings(JSON.stringify([
      { key: "mod+alt+l", command: "editor.action.formatDocument" },
      { key: "mod+alt+l", command: "-editor.action.peekDefinition" },
      { key: "mod+k mod+t", command: "workbench.action.nothing", when: "editorTextFocus", args: { x: 1 } },
    ]));
    assert.deepEqual(array["editor.action.formatDocument"], [{ key: "mod+alt+l", command: "editor.action.formatDocument", when: null, args: null }]);
    assert.deepEqual(array["editor.action.peekDefinition"], [{ key: "mod+alt+l", command: "-editor.action.peekDefinition", when: null, args: null }]);
    assert.equal(array["workbench.action.nothing"][0].args.x, 1);

    // A keybindings.json a reader pastes in keeps its `when` and `args`; the shape
    // this app stores (keyed by command) is read too, so the JSON page round-trips.
    const keyed = parseKeybindings(JSON.stringify({ "editor.action.formatDocument": [{ key: "mod+k", command: "editor.action.formatDocument" }] }));
    assert.equal(keyed["editor.action.formatDocument"][0].key, "mod+k");

    for (const junk of ["", "not json", "{}", "[]", "null"]) {
      browser.store.set("pi-web:editor-keybindings", junk);
      assert.equal(Object.keys(readKeybindings()).length, 0, `${JSON.stringify(junk)} is not a keyboard`);
    }

    writeKeybindings(array);
    assert.equal(JSON.parse(browser.store.get("pi-web:editor-keybindings"))["editor.action.formatDocument"][0].key, "mod+alt+l");
  } finally {
    browser.restore();
  }
});

test("a shortcut is added at its chord; a command keeps the defaults the user did not take away", async () => {
  const { EMPTY_KEYBINDINGS, withKeybinding, withoutKeybinding, effectiveKeybindings, effectiveOfCommand } = await load();
  const command = "editor.action.formatDocument";
  const defaults = effectiveOfCommand(command, EMPTY_KEYBINDINGS).map((entry) => entry.key);
  assert.ok(defaults.length > 0, "Monaco ships this command a key");

  // VS Code's model, and the one the resolver implements: binding a command to a
  // new chord *adds* a way to run it. The default chords stay, because a
  // keybindings.json entry does not remove them — only a `-command` entry does.
  const file = withKeybinding(EMPTY_KEYBINDINGS, { key: "mod+alt+l", command });
  const live = effectiveOfCommand(command, file);
  assert.deepEqual(live.map((entry) => entry.key).sort(), [...new Set(["mod+alt+l", ...defaults])].sort());
  const mine = live.find((entry) => entry.key === "mod+alt+l");
  assert.equal(mine.source, "user");
  assert.equal(mine.replaces, null, "nothing of the command's own sits at the new chord");

  // Bind *at* a command's own default chord, with no `when`, and that default is
  // covered: one live rule, and the row can say which default it took over.
  const at = withKeybinding(EMPTY_KEYBINDINGS, { key: defaults[0], command, when: null });
  const moved = effectiveOfCommand(command, at);
  const taken = moved.filter((entry) => entry.key === defaults[0]);
  assert.equal(taken.length, 1, "the same chord, the same command, no clause: one rule");
  assert.equal(taken[0].source, "user");
  assert.ok(taken[0].replaces, "the row shows the built-in this entry covers");

  // Two entries for one command are a re-list, not an append: a command ends up
  // with the chords the user wrote, never with an old one left behind.
  // "Add shortcut" gains a chord beside the one already written; "Change" is a
  // different operation, and it is `withOnlyChord`.
  const added = withKeybinding(file, { key: "f6", command });
  assert.deepEqual(added[command].map((entry) => entry.key).sort(), ["f6", "mod+alt+l"]);
  const { withOnlyChord } = await load();
  const changed = withOnlyChord(added, { key: "mod+alt+j", command, when: null, args: null });
  assert.deepEqual(changed[command].map((entry) => entry.key), ["mod+alt+j"], "the key typed is the key, not an extra one");

  const back = withoutKeybinding(changed, { command, key: "mod+alt+j" });
  assert.deepEqual(back[command] ?? [], [], "removing the last entry leaves the command to its defaults");
  assert.deepEqual(effectiveOfCommand(command, back).map((entry) => entry.key).sort(), [...defaults].sort());
  assert.ok(effectiveKeybindings(file).length > 180, "the whole keyboard is still there: every live binding, plus the user's");
});

test("an unbind silences one chord of a command that has several", async () => {
  const { EMPTY_KEYBINDINGS, withUnboundChord, withCommandReset, effectiveOfCommand, isRemoval, removalTarget } = await load();
  const command = "cancelSelection";
  const before = effectiveOfCommand(command, EMPTY_KEYBINDINGS).map((entry) => entry.key);
  assert.deepEqual(before, ["escape", "shift+escape"], "Monaco ships cancelSelection a primary and a secondary chord");

  const silenced = withUnboundChord(EMPTY_KEYBINDINGS, command, "shift+escape");
  assert.ok(isRemoval(silenced[command][0]), "the unbind is VS Code's `-command` form");
  assert.equal(removalTarget(silenced[command][0].command), command);

  const live = effectiveOfCommand(command, silenced);
  assert.ok(live.some((entry) => entry.key === "shift+escape" && entry.unbound && entry.source === "user"), "the page shows the key as unbound");
  const running = live.filter((entry) => !entry.unbound).map((entry) => entry.key);
  assert.deepEqual(running, ["escape"], "only the chord named is taken away; the other default still runs");

  const both = withUnboundChord(silenced, command, "escape");
  assert.deepEqual(effectiveOfCommand(command, both).filter((entry) => !entry.unbound).map((entry) => entry.key), [], "silencing both chords leaves the command unbound, and it stays in the command palette");

  const cleared = withCommandReset(silenced, command);
  assert.deepEqual(cleared[command] ?? [], [], "Reset drops every entry the user wrote for the command");
  assert.deepEqual(effectiveOfCommand(command, cleared).map((entry) => entry.key), before);
});

test("a conflict between the user's shortcuts is news; Monaco's own shared keys are not", async () => {
  const { EMPTY_KEYBINDINGS, withKeybinding, effectiveKeybindings, keybindingConflicts, liveChords } = await load();
  let file = EMPTY_KEYBINDINGS;
  file = withKeybinding(file, { key: "mod+alt+l", command: "editor.action.formatDocument" });
  file = withKeybinding(file, { key: "mod+alt+l", command: "editor.action.revealDefinition" });

  const conflicts = keybindingConflicts(effectiveKeybindings(file));
  const mine = conflicts.get("mod+alt+l");
  assert.ok(mine, "two of the user's commands on one chord is a conflict");
  assert.equal(mine.userInvolved, true);
  assert.equal(mine.conditional, false);
  assert.equal(mine.entries.length, 2);

  // The same chord on two commands, each with its own `when`: Monaco decides by the
  // clause, so the page calls it conditional instead of calling it broken.
  let conditional = EMPTY_KEYBINDINGS;
  conditional = withKeybinding(conditional, { key: "mod+shift+d", command: "editor.action.formatDocument", when: "editorTextFocus" });
  conditional = withKeybinding(conditional, { key: "mod+shift+d", command: "editor.action.peekDefinition", when: "editorHasSelection" });
  const soft = keybindingConflicts(effectiveKeybindings(conditional)).get("mod+shift+d");
  assert.ok(soft && soft.conditional, "a pair of `when` clauses is a decision, not a dead key");

  // Monaco's own defaults share chords (its accessibility and `altIsNotBound`
  // families). They are reported, and marked as not the user's.
  const builtIn = keybindingConflicts(effectiveKeybindings(EMPTY_KEYBINDINGS));
  const shared = [...builtIn.entries()].filter(([, info]) => !info.userInvolved);
  assert.ok(shared.length > 0, "Monaco's defaults share chords — the page must not blame the user for them");
  assert.ok(shared.every(([, info]) => info.entries.every((entry) => entry.source === "default")));

  const chords = liveChords(effectiveKeybindings(file));
  assert.equal(chords.get("mod+alt+l").length, 2);
});

test("the rules handed Monaco are the user's, and only the user's", async () => {
  const { EMPTY_KEYBINDINGS, withKeybinding, withUnboundChord, keybindingRulesOf, PI_DESK_COMMANDS } = await load();
  let file = EMPTY_KEYBINDINGS;
  file = withKeybinding(file, { key: "mod+alt+l", command: "editor.action.formatDocument", args: { x: 1 } });
  file = withUnboundChord(file, "editor.action.marker.nextInFiles", "shift+f8");
  file = withKeybinding(file, { key: "not a key", command: "editor.action.revealDefinition" });

  const rules = keybindingRulesOf(file);
  assert.equal(rules.length, 2, "an unparseable chord is skipped, not registered as garbage");
  const rebound = rules.find((rule) => rule.command === "editor.action.formatDocument");
  assert.ok(rebound.keybinding > 0, "a rule is a number, as Monaco's addKeybindingRules takes it");
  assert.deepEqual(rebound.commandArgs, { x: 1 });
  const removal = rules.find((rule) => rule.command === "-editor.action.marker.nextInFiles");
  assert.ok(removal, "the `-command` form is kept for Monaco's own removals pass");

  for (const desk of PI_DESK_COMMANDS) {
    assert.ok(!rules.some((rule) => rule.command === desk.id), `${desk.id} carries its chord on its registration; a second rule of equal weight makes the winner the mount order`);
  }
  assert.ok(!rules.some((rule) => (rule.command ?? "").startsWith("pi.markdown.")), "the Markdown commands are registered, not rules");
});

test("the JSON page's text round-trips, and refuses what it cannot read by name", async () => {
  const { EMPTY_KEYBINDINGS, withKeybinding, withUnboundChord, toKeybindingsJson, keybindingsFromJson } = await load();
  let file = EMPTY_KEYBINDINGS;
  file = withKeybinding(file, { key: "mod+k mod+t", command: "editor.action.formatDocument", when: "editorTextFocus" });
  file = withUnboundChord(file, "editor.action.marker.nextInFiles", "f8");

  const text = toKeybindingsJson(file);
  assert.ok(text.trimStart().startsWith("["), "the array form, as keybindings.json is written");
  const read = keybindingsFromJson(text);
  assert.deepEqual(read.rejected, []);
  assert.deepEqual(read.file, file, "what the page shows, the page can write back");

  const refused = keybindingsFromJson(JSON.stringify([
    { key: "mod+alt+l" },
    { command: "editor.action.formatDocument" },
    { key: "hyper+x", command: "editor.action.formatDocument" },
    "a string",
    { key: "mod+alt+k", command: "editor.action.formatDocument" },
  ]));
  assert.equal(refused.rejected.length, 4, "each refused entry is named");
  assert.ok(refused.rejected.some((line) => /hyper\+x/.test(line)));
  assert.deepEqual(Object.keys(refused.file), ["editor.action.formatDocument"]);
  assert.deepEqual(refused.file["editor.action.formatDocument"].map((entry) => entry.key), ["mod+alt+k"]);
});

test("the catalog is the whole keyboard: Monaco, Pi Desk, and the Markdown commands", async () => {
  const browser = installBrowser();
  try {
  const { commandCatalog, MONACO_COMMAND_IDS, PI_DESK_COMMANDS, commandInfo, KEYBINDINGS_MONACO_VERSION } = await load();
  const { MONACO_VERSION } = await import("./monaco-generated.ts");
  assert.equal(KEYBINDINGS_MONACO_VERSION, MONACO_VERSION, "the page says which Monaco the keyboard was read from");

  const catalog = commandCatalog();
  assert.ok(catalog.length >= MONACO_COMMAND_IDS.length + PI_DESK_COMMANDS.length);
  const save = commandInfo("pi.editor.save");
  assert.equal(save.kind, "pi-desk");
  assert.equal(save.labelKey, "editor.command.save");
  assert.deepEqual(save.defaults.map((entry) => entry.key), ["mod+s"]);

  const find = commandInfo("editor.action.find");
  assert.equal(find.hasNoDefault, true, "Monaco gives `find` no key; Pi Desk supplies mod+f, and the page must be able to tell the two apart");

  // The Markdown commands are only on the keyboard while the feature's own switch
  // is on, so the page shows the keyboard the editor actually has.
  const { saveMarkdownSettings } = await import("../markdown/config.ts");
  const markdown = commandCatalog().filter((entry) => entry.kind === "markdown");
  assert.ok(markdown.length > 20, "the Markdown commands are in the list, so their keys are editable here");
  assert.ok(markdown.some((entry) => entry.defaults.length > 0), "with the shortcuts on, the Markdown commands that have chords show them");
  saveMarkdownSettings({ shortcutsEnabled: false });
  const off = commandCatalog().filter((entry) => entry.kind === "markdown");
  assert.ok(off.every((entry) => entry.defaults.length === 0), "with the shortcuts off, the page must not offer keys the editor does not have");
  saveMarkdownSettings({ shortcutsEnabled: true });
  assert.ok(commandCatalog().filter((entry) => entry.kind === "markdown").some((entry) => entry.defaults.length > 0), "and they come back with the switch on");
  } finally {
    browser.restore();
  }
});

test("the Markdown overrides the bridge is handed follow the record", async () => {
  const { EMPTY_KEYBINDINGS, withKeybinding, withUnboundChord, markdownChordOverrides } = await load();
  const id = "pi.markdown.tableFormat";
  assert.deepEqual(markdownChordOverrides(EMPTY_KEYBINDINGS)[id], undefined, "a command the user did not touch is absent, so its registration keeps its own chords");

  const rebound = withKeybinding(EMPTY_KEYBINDINGS, { key: "ctrl+alt+enter", command: id });
  assert.deepEqual(markdownChordOverrides(rebound)[id], ["ctrl+alt+enter"]);

  const unbound = withUnboundChord(rebound, id, "ctrl+alt+enter");
  assert.deepEqual(markdownChordOverrides(unbound)[id], [], "a command left with no chord registers with no key");
});

test("the default chord label is the command's own key, in the platform's ink", async () => {
  const { defaultChordLabel, commandInfo } = await load();
  assert.equal(defaultChordLabel("editor.action.marker.nextInFiles", "mac"), "F8", "one label, the command's primary key");
  assert.deepEqual(commandInfo("editor.action.marker.nextInFiles").defaults.map((entry) => entry.key), ["f8"], "one chord of its own, one row — shift+f8 is `marker.prevInFiles`'s key");
  assert.deepEqual(commandInfo("cancelSelection").defaults.map((entry) => entry.key), ["escape", "shift+escape"], "a command with a secondary chord lists both");
  assert.equal(defaultChordLabel("pi.editor.save", "mac"), "⌘S");
  assert.equal(defaultChordLabel("pi.editor.save", "linux"), "Ctrl+S", "mod is Ctrl off a Mac");
  assert.equal(defaultChordLabel("editor.action.find", "mac"), null, "no default, no label");
});

test("the keyboard page lists one row per live binding, and every row keys itself", async () => {
  const browser = installBrowser();
  try {
    const { EMPTY_KEYBINDINGS, effectiveKeybindings, rowKeys, commandInfo } = await load();
    const rows = effectiveKeybindings(EMPTY_KEYBINDINGS);

    // The page keys a row by command, chord and clause. Two rows with one identity are
    // two React children with one key — the warning that named
    // `cancelSelection|escape|textInputFocus` — and a child React is free to drop.
    const identities = rows.map((entry) => `${entry.command}|${entry.key}|${entry.when ?? ""}`);
    assert.deepEqual(
      identities.filter((id, index) => identities.indexOf(id) !== index),
      [],
      "two rows share the identity the page keys them by",
    );
    assert.deepEqual(
      rowKeys(rows).filter((key, index, all) => all.indexOf(key) !== index),
      [],
      "rowKeys handed one key out twice",
    );

    // The repeat came from Monaco registering a platform rule beside the rule that
    // applies on every platform: `cursorDown` carries `primary: down` and
    // `mac: { primary: down }`. A row is the binding, not the platform's variant of it,
    // so one row lists it and the wider rule owns it.
    const down = commandInfo("cursorDown").defaults.filter((entry) => entry.key === "down");
    assert.equal(down.length, 1, "the Mac variant of a chord the command already has is not a second row");
    assert.equal(down[0].platform, null, "the rule that applies on every platform wins the row");
    assert.ok(
      commandInfo("cursorDown").defaults.some((entry) => entry.key === "ctrl+n" && entry.platform === "mac"),
      "a chord that exists only on a Mac is its own row",
    );

    // The page's own guard, so a repeat can never become a dropped row: the second and
    // third copy of one identity take a counter.
    const base = rowKeys(rows)[0];
    assert.deepEqual(rowKeys([rows[0], rows[0], rows[0]]), [base, `${base}#1`, `${base}#2`]);
  } finally {
    browser.restore();
  }
});
