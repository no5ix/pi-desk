import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The branch page, in a real browser.
 *
 * A project can carry forty branches, and the list is a tree of the prefix each
 * branch name already carries: the branch this folder is on, the branches that own
 * a folder of their own, then the rest grouped — and every group starts folded, with
 * its arrow and its count, so a long project opens as folders, not as a wall of
 * names. A filter box sits above it for the project that is too long to scan.
 * Pressing a group's row opens it, typing narrows the list, Escape closes the menu,
 * and the row's name is the switch. All of that is behaviour only a browser can show.
 *
 * `?short=1` is the control pass: a three-branch project gets no box at all, so the
 * check cannot pass by always having one.
 */
const out = "test-results/branch-menu-filter";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/branch-menu-filter.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

function serve() {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js);
      return;
    }
    if (url.pathname === "/styles.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(css);
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** The rows of the tree, in the order the panel paints them. A leaf carries the
 *  full branch name (`data-branch`) and shows the part its group has not said; a
 *  group carries its prefix (`data-group`) and the arrow that folds it. */
const STATE = () => ({
  rows: Array.from(document.querySelectorAll(".sidebar-project-context-menu-row--branch .sidebar-project-context-menu-branch-name")).map(
    (el) => ({ label: el.textContent.trim(), branch: el.dataset.branch }),
  ),
  groups: Array.from(document.querySelectorAll(".sidebar-project-context-menu-branch-group")).map((el) => {
    const name = el.querySelector(".sidebar-project-context-menu-branch-name");
    return {
    prefix: name.dataset.group,
    label: name.textContent.trim(),
    expanded: el.getAttribute("aria-expanded"),
    badge: el.querySelector(".sidebar-project-context-menu-branch-tag")?.textContent.trim() ?? null,
    };
  }),
  box: (() => {
    const el = document.querySelector(".sidebar-project-context-menu-filter-input");
    return el ? { value: el.value, placeholder: el.placeholder, focused: el === document.activeElement } : null;
  })(),
  menuItems: document.querySelectorAll(".sidebar-project-context-menu button[role='menuitem']").length,
  hint: document.querySelector(".sidebar-project-context-menu-hint")?.textContent.trim() ?? null,
  calls: window.__calls,
});

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
const server = await serve();
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForSelector(".sidebar-project-context-menu");

const folded = await page.evaluate(STATE);
assert.ok(folded.box, "a twelve-branch list opens with the filter box above the tree");
assert.equal(folded.box.value, "", "and it starts empty: the tree is the list");
// 9 local + 3 remote = 12 branches, and the first read is folders: the checkout's branch,
// the branch the project's own folder holds and the bare names are rows, every prefix is a
// folded group, and a folded group's children — `origin/claude` under `origin` included —
// are not in the list at all.
assert.deepEqual(folded.rows.map((row) => row.branch), ["feat/x", "main", "probe"],
  "only the names that stand outside a folder are visible at the first read");
assert.deepEqual(
  folded.groups.map((group) => `${group.prefix}:${group.expanded}`),
  ["bak:false", "claude:false", "fix:false", "origin:false", "release:false"],
  "every prefix starts folded, and the nested `origin/claude` is not on screen under a folded parent",
);
for (const group of folded.groups) {
  assert.ok(group.badge, `${group.prefix}: a folded group counts the branches it hides`);
}
await page.screenshot({ path: `${out}/first-read.png` });

// Press every group's row, the gesture the arrow is for, and the tree is the list again —
// nested groups included, since a child row only exists once its parent is open.
for (let round = 0; round < 12; round += 1) {
  const opened = await page.evaluate(() => {
    const row = document.querySelector('.sidebar-project-context-menu-branch-group[aria-expanded="false"]');
    if (!row) return false;
    row.click();
    return true;
  });
  if (!opened) break;
}
const open = await page.evaluate(STATE);
assert.equal(open.rows.length, 12, "every branch is a row once its group is open");
assert.deepEqual(
  open.groups.map((group) => `${group.prefix}:${group.expanded}`),
  ["bak:true", "claude:true", "fix:true", "origin:true", "origin/claude:true", "release:true"],
  "each press opens the group it names, and opening a parent reveals the group nested in it",
);
assert.equal(open.menuItems, open.rows.length + open.groups.length + 1, "the fetch row, the groups and the branches are the menu's items");
assert.equal(open.rows[0].branch, "feat/x", "the branch this session's folder is on stands at the head of the list");
assert.equal(open.rows[1].branch, "main", "then the branch the project's own folder holds");
assert.ok(
  open.rows.slice(2).every((row) => !["feat/x", "main"].includes(row.branch)),
  "and the rest are below",
);
assert.deepEqual(
  open.rows.map((row) => row.branch),
  [
    "feat/x",
    "main",
    "probe",
    "bak/4old",
    "claude/settings-layout-review-8265af",
    "fix/a",
    "fix/b",
    "fix/c",
    "origin/HEAD",
    "origin/main",
    "origin/claude/settings-x",
    "release/1.0",
  ],
  "names that stand on their own, then the prefix groups in order; inside a group its own"
  + " branches come first and its sub-prefixes (`origin` holds `claude`) follow",
);
assert.deepEqual(
  open.rows.filter((row) => row.branch.startsWith("fix/")).map((row) => row.label),
  ["a", "b", "c"],
  "under the `fix` group a branch is named by what the group's row did not already say",
);
assert.equal(open.rows.find((row) => row.branch === "probe").label, "probe", "a branch with no prefix is named whole");

const branchRow = (branch) => `.sidebar-project-context-menu-row--branch:has([data-branch="${branch}"]) button[role="menuitem"]`;
const branchTitle = (branch) => page.getAttribute(branchRow(branch), "title");
const currentRow = page.locator(".sidebar-project-context-menu-row--branch:has([data-branch='feat/x']) button[role='menuitem']");
assert.equal(await currentRow.getAttribute("aria-current"), "true", "the current branch is marked in its own row");
assert.match(await currentRow.getAttribute("title"), /This worktree is on feat\/x/, "and says which worktree is on it");
// The glyph the user asked for: this checkout is a linked worktree (`/repo-worktrees/feat-x`),
// so the current row wears the checkout glyph. It used to wear the project folder — a row
// about the branch, on a rule that matched the folder's name against it — and a session in
// a worktree read its whole header as a plain folder.
const currentGlyph = await page.evaluate(() => {
  const name = document.querySelector('.sidebar-project-context-menu-row--branch [data-branch="feat/x"]');
  const first = name?.closest("button")?.querySelector(".sidebar-project-context-menu-branch-mark svg path");
  return first?.getAttribute("d") ?? null;
});
assert.ok(currentGlyph?.startsWith("M4 4h9a2 2"), "the current row's mark is the worktree's own drawing");
assert.equal(
  await branchTitle("main"),
  "main is checked out in the project's own folder — work there",
  "a branch checked out in the main checkout says so, and points at that folder",
);
assert.equal(await branchTitle("fix/b"), "Check out fix/b in the current checkout", "an ordinary row says the switch its name performs");
assert.equal(
  await branchTitle("origin/main"),
  "Remote branch — checking it out creates a local tracking branch",
  "a remote row says what checking it out does",
);
assert.equal(
  await page.locator('.sidebar-project-context-menu-row--branch:has([data-branch="fix/b"]) .sidebar-project-context-menu-branch-action').count(),
  2,
  "two actions per switchable row: the clear, then the worktree this branch can start",
);
assert.equal(
  await page.locator('.sidebar-project-context-menu-row--branch:has([data-branch="feat/x"]) .sidebar-project-context-menu-branch-action').count(),
  2,
  "the branch this folder is on offers a worktree of its own: the form starts a new branch off it, so git is never asked to check it out twice",
);
// The clear is on every row, and switched off where the branch has no checkout of its own:
// `fix/b` has none and `main` stands in the project's own folder (git refuses to remove
// that), while `feat/x` is the linked worktree this folder is on. The row is never disabled
// — its name is the switch — only that one gesture is.
const clearButton = (branch) => page
  .locator(`.sidebar-project-context-menu-row--branch:has([data-branch="${branch}"]) .sidebar-project-context-menu-branch-action--remove`);
assert.equal(await clearButton("fix/b").isDisabled(), true, "a branch with no worktree of its own has nothing to remove");
assert.equal(await clearButton("main").isDisabled(), true, "the project's own folder is never a checkout to take away");
assert.equal(await clearButton("feat/x").isEnabled(), true, "the worktree this folder stands on is");
assert.equal(await clearButton("feat/x").getAttribute("title"), "Remove feat/x's worktree checkout and move its folder to the Trash; the branch is kept",
  "and the icon says what it removes, in the words of this row");
assert.equal(await clearButton("fix/b").getAttribute("title"), "This branch has no worktree checkout to remove",
  "and a greyed one says why");
// No "Worktrees…" page any more, and no step back to "Project actions": the branches
// that own a folder are rows here, and the panel opened on this page.
assert.equal(await page.locator(".sidebar-project-context-menu-back").count(), 0, "no back row to Project actions");
assert.equal(await page.getByText("Worktrees…").count(), 0, "no Worktrees… item: the branches that own a folder are rows here");
assert.equal(await page.getByText("More actions").count(), 0, "the panel does not open on a Project actions step, so there is nothing to come back from");
assert.equal(await page.locator(".sidebar-project-context-menu-heading").count(), 1, "one title, naming this page");
assert.equal((await page.locator(".sidebar-project-context-menu-heading > span").first().textContent())?.trim(), "Switch branch", "and the title is the panel's own, not a step it came from");
assert.equal(await page.locator(".sidebar-project-context-menu-heading .sidebar-project-context-menu-fetch").count(), 1,
  "the fetch sits in the title row's corner, above the list");
assert.equal((await page.locator(".sidebar-project-context-menu-fetch").textContent())?.trim(), "\u21bb", "and it is the glyph alone: no words take the list's first line");
assert.equal(await page.locator(".sidebar-project-context-menu-row:not(.sidebar-project-context-menu-row--branch):not(.sidebar-project-context-menu-row--fetch)").count(), 0,
  "the fetch row and the tree are the whole menu");

// The title row's controls are neighbours at its trailing edge: the page's name at the
// leading edge, then the search box hard against the refresh glyph. The row used to
// paint the same name a second time on the glyph's left, so the field sat in the row's
// middle and the panel said "Switch branch" twice.
const nameRect = await page.locator(".sidebar-project-context-menu-heading > span").first().boundingBox();
const fieldRect = await page.locator(".sidebar-project-context-menu-filter").boundingBox();
const fetchRect = await page.locator(".sidebar-project-context-menu-fetch").boundingBox();
const rowRect = await page.locator(".sidebar-project-context-menu-heading").first().boundingBox();
assert.ok(nameRect && fieldRect && fetchRect && rowRect, "the row, its name, the field and the glyph are on screen");
assert.ok(fieldRect.x > nameRect.x + nameRect.width, "the page's name keeps the row's leading edge, ahead of the field");
const gap = fetchRect.x - (fieldRect.x + fieldRect.width);
assert.ok(gap >= 0 && gap <= 12,
  `the search box sits beside the refresh button, not in the row's middle (gap ${gap.toFixed(1)}px in a ${rowRect.width.toFixed(0)}px row)`);
const headingWords = (await page.locator(".sidebar-project-context-menu-heading").first().innerText()).replace(/\s+/g, " ").trim();
assert.equal(headingWords.split("Switch branch").length - 1, 1, `the row names this page once (${headingWords})`);
// The row on its own, so the picture shows what the numbers above measured.
await page.locator(".sidebar-project-context-menu-heading").first().screenshot({ path: `${out}/heading.png` });

// Typing narrows the list, in any case.
await page.click(".sidebar-project-context-menu-fetch");
await page.fill(".sidebar-project-context-menu-filter-input", "fix/");
let state = await page.evaluate(STATE);
assert.deepEqual(state.rows.map((row) => row.branch), ["fix/a", "fix/b", "fix/c"], "the query narrows the list to the matches");
assert.deepEqual(state.groups.map((group) => `${group.prefix}:${group.expanded}`), ["fix:true"],
  "a query keeps the group's row over its matches, and a search that answered from inside a folded group would be a dead end, so it unfolds");
assert.deepEqual(state.rows.map((row) => row.label), ["a", "b", "c"], "a leaf's label is the name git takes, the row keeps the branch");
assert.ok(state.box.focused, "the box keeps focus while typing");
await page.screenshot({ path: `${out}/filtered.png` });

// A substring in the middle, in a different case, narrows across the whole list.
await page.fill(".sidebar-project-context-menu-filter-input", "Settings");
state = await page.evaluate(STATE);
assert.deepEqual(
  state.rows.map((row) => row.branch),
  ["claude/settings-layout-review-8265af", "origin/claude/settings-x"],
  "the substring matches local and remote branches in the middle of the name",
);
assert.equal(state.box.value, "Settings", "the box keeps what was typed");
assert.ok(state.menuItems >= state.rows.length, "the list follows the box, the menu does not rebuild under the finger");

// A query that matches nothing says so: an empty list that looks like a bug is worse
// than a sentence.
await page.fill(".sidebar-project-context-menu-filter-input", "zzz");
state = await page.evaluate(STATE);
assert.equal(state.rows.length, 0, "a query with no match leaves no row");
assert.match(state.hint, /No branch matches/, "and the panel says why");
await page.screenshot({ path: `${out}/no-match.png` });

// Escape closes the menu, as it closes every other menu in the app.
await page.locator(".sidebar-project-context-menu-filter-input").press("Escape");
state = await page.evaluate(STATE);
assert.deepEqual(state.calls.at(-1), ["close"], "Escape closes the menu");

// The arrow folds a group. The leaves go away, the group's row says how many are
// hidden, and unfolding puts the list back exactly as it was.
await page.fill(".sidebar-project-context-menu-filter-input", "");
const full = (await page.evaluate(STATE)).rows.map((row) => row.branch);
assert.equal(full.length, 12, "an emptied box is the full list again");
await page.click('.sidebar-project-context-menu-branch-group:has([data-group="fix"])');
const foldedFix = await page.evaluate(STATE);
assert.deepEqual(
  foldedFix.groups.find((group) => group.prefix === "fix"),
  { prefix: "fix", label: "fix", expanded: "false", badge: "3 branches" },
  "the folded group is marked closed and counts what it hides",
);
assert.deepEqual(foldedFix.rows.map((row) => row.branch), full.filter((branch) => !branch.startsWith("fix/")),
  "the folded group's branches are gone from the list, and only they");
await page.screenshot({ path: `${out}/folded.png` });
await page.click('.sidebar-project-context-menu-branch-group:has([data-group="fix"])');
const unfolded = await page.evaluate(STATE);
assert.equal(unfolded.groups.find((group) => group.prefix === "fix").expanded, "true", "the arrow opens it again");
assert.deepEqual(unfolded.rows.map((row) => row.branch), full, "and the list is the list it was");

// The name is the switch; the icon is the worktree, and it is named as such.
await page.click(branchRow("main"));
await page.click('.sidebar-project-context-menu-row--branch:has([data-branch="fix/b"]) .sidebar-project-context-menu-branch-action[title*="New worktree from"]');
state = await page.evaluate(STATE);
assert.deepEqual(
  state.calls.filter((call) => call[0] === "switch" || call[0] === "worktree"),
  [["switch", "main"], ["worktree", "fix/b"]],
  "one click switches to a branch, one opens the new-worktree form for it",
);
// The row's clear asks for the removal of that row's worktree, and of that one only.
const rowSlot = (branch) => page
  .locator(`.sidebar-project-context-menu-row--branch:has([data-branch="${branch}"]) .sidebar-project-context-menu-branch-action--remove`);
const rowBox = (branch) => page.locator(`.sidebar-project-context-menu-row--branch:has([data-branch="${branch}"])`).boundingBox();
const nameBox = (branch) => page
  .locator(`.sidebar-project-context-menu-row--branch:has([data-branch="${branch}"]) .sidebar-project-context-menu-branch-name`).boundingBox();
const boxesOf = async (branch) => {
  // The measure is the row's own: the list scrolls as its buttons are clicked, so a
  // viewport — or even a panel — coordinate measures the scroll. What must not move is the
  // slot and the name inside the row, and the row's own size.
  const row = await rowBox(branch);
  const rel = (box) => ({
    x: Math.round((box.x - row.x) * 10) / 10,
    y: Math.round((box.y - row.y) * 10) / 10,
    width: Math.round(box.width * 10) / 10,
    height: Math.round(box.height * 10) / 10,
  });
  return {
    menu: Math.round((await page.locator(".sidebar-project-context-menu").boundingBox()).width * 10) / 10,
    row: { width: Math.round(row.width * 10) / 10, height: Math.round(row.height * 10) / 10 },
    slot: rel(await rowSlot(branch).boundingBox()),
    name: rel(await nameBox(branch)),
  };
};
const TRASH_CLASS = "sidebar-project-context-menu-branch-action sidebar-project-context-menu-branch-action--remove";
const idleBoxes = await boxesOf("feat/x");
await clearButton("feat/x").click();
state = await page.evaluate(STATE);
assert.deepEqual(
  state.calls.filter((call) => call[0] === "remove"),
  [["remove", "/repo-worktrees/feat-x"]],
  "the clear names the worktree it is asking to remove",
);
// One slot, four states, and nothing ever pops out of the row: the trash asks, the tick
// answers, the question mark is git's refusal (changes, submodules), the disc works.
// First press: the trash becomes the tick, in the same slot of the same row.
assert.equal(await rowSlot("feat/x").getAttribute("class"), `${TRASH_CLASS} sidebar-project-context-menu-branch-action--remove--confirm`,
  "the trash became the tick, in the same slot of the same row");
assert.equal(await rowSlot("feat/x").getAttribute("title"), "Confirm: remove feat/x's worktree checkout and its folder",
  "the tick says what the second press does");
assert.equal(await rowSlot("main").getAttribute("class"), TRASH_CLASS, "one row asks at a time: the others keep their trash");
const tickBoxes = await boxesOf("feat/x");
// The tick asks git, without force. For a checkout with changes it is refused, and the
// answer is the question mark — the app never discards uncommitted files on a bare press,
// and never grows a dialog to say so.
await rowSlot("feat/x").click();
assert.equal(await rowSlot("feat/x").getAttribute("class"), `${TRASH_CLASS} sidebar-project-context-menu-branch-action--remove--force`,
  "git's refusal is the question mark, in the same slot");
assert.equal(await rowSlot("feat/x").getAttribute("title"),
  "This checkout has changes or submodules — press to force-remove feat/x's checkout and send its folder to the Trash",
  "the question says what this press costs");
assert.equal(await page.locator(".sidebar-project-context-menu-confirm").count(), 0,
  "nothing popped out: the list has no confirm strip in any state");
assert.deepEqual((await page.evaluate(STATE)).calls.filter((call) => call[0] === "confirm"), [["confirm", "/repo-worktrees/feat-x", false]],
  "the tick asked git first, without force");
const questionBoxes = await boxesOf("feat/x");
// The question mark: the disc, switched off, while git removes the checkout, the folder
// goes to the Trash, and git prunes its record.
await rowSlot("feat/x").click();
assert.match(await rowSlot("feat/x").getAttribute("class"), /is-removing/, "the slot is the disc while the removal runs");
assert.equal(await rowSlot("feat/x").isDisabled(), true, "and it is switched off, so one removal runs at a time");
assert.equal(await rowSlot("feat/x").getAttribute("title"), "Removing feat/x's worktree checkout…",
  "the disc says which checkout is being removed");
assert.deepEqual((await page.evaluate(STATE)).calls.filter((call) => call[0] === "confirm"),
  [["confirm", "/repo-worktrees/feat-x", false], ["confirm", "/repo-worktrees/feat-x", true]],
  "the question mark is the press that carries the force");
const discBoxes = await boxesOf("feat/x");
// The removal lands: the disc goes and the slot is the trash again — this is where the chip
// re-reads the branch picker and the worktree list.
await page.evaluate(() => window.__finishRemoval());
await page.waitForFunction(() => !document.querySelector(".is-removing"));
assert.equal(await rowSlot("feat/x").getAttribute("class"), TRASH_CLASS, "the slot is the trash again once the removal has landed");
const settledBoxes = await boxesOf("feat/x");
// The four states are one box. Arming a row, git's refusal, the running removal and the row
// settling back change no geometry: the names in the list never jump under a reader's eye.
for (const [state, boxes] of [["tick", tickBoxes], ["question", questionBoxes], ["running", discBoxes], ["settled", settledBoxes]]) {
  assert.equal(boxes.menu, idleBoxes.menu, `the ${state} panel is the same width as the idle panel`);
  for (const key of ["width", "height"]) {
    assert(Math.abs(boxes.row[key] - idleBoxes.row[key]) < 0.5, `the ${state} row keeps its ${key} (${boxes.row[key]} vs ${idleBoxes.row[key]})`);
  }
  for (const key of ["x", "y", "width", "height"]) {
    assert(Math.abs(boxes.slot[key] - idleBoxes.slot[key]) < 0.5,
      `the ${state} removal slot keeps the idle slot's ${key} in the row (${boxes.slot[key]} vs ${idleBoxes.slot[key]})`);
    assert(Math.abs(boxes.name[key] - idleBoxes.name[key]) < 0.5, `the ${state} branch name keeps its ${key} in the row (${boxes.name[key]} vs ${idleBoxes.name[key]})`);
  }
}
server.close();

// The short project: three branches is a list you read. No box.
const short = await browser.newPage({ viewport: { width: 900, height: 800 } });
const shortServer = await serve();
await short.goto(`http://127.0.0.1:${shortServer.address().port}/?short=1`);
await short.waitForSelector(".sidebar-project-context-menu");
const shortState = await short.evaluate(STATE);
assert.equal(shortState.box, null, "a three-branch project gets no filter box");
// The list is short, and the fold is the same rule: the two names outside a folder are
// rows, the one under `fix` waits in its group. A short project is read, not filtered.
assert.deepEqual(shortState.rows.map((row) => row.branch), ["feat/x", "main"],
  "the checkout's branch and the branch the project's folder holds, with the prefixed name folded");
assert.deepEqual(shortState.groups.map((group) => `${group.prefix}:${group.expanded}`), ["fix:false"],
  "a short project folds its prefix too, and counts what it hides");
assert.ok(shortState.rows.some((row) => row.branch === "main"), "including the one the project's folder holds");
await short.screenshot({ path: `${out}/short.png` });
shortServer.close();
await browser.close();

console.log(
  `branch tree: ${open.rows.length} branches open as ${open.groups.length} prefix groups with their arrows, `
    + `the checkout's branch at the head, a fold hides 3 and puts them back, `
    + `the filter box appears for the long project only (typed `
    + `"fix/" -> 3, "Settings" -> 2, "zzz" -> the no-match sentence), Escape closes the menu, and the short project keeps none`,
);
