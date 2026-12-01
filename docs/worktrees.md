# Worktrees in Pi Web

Pi Web can show all Git worktrees for one project in the sidebar. Use this when you want to keep separate checkouts for different branches, while keeping the project's sessions grouped together.

## Where the Worktree Controls Are

Worktrees are managed from a project's `…` menu in the sidebar's project tree. Choose `Worktrees…` to see the project's checkouts; in the desktop app this is a native menu, in the browser a small menu page.

For a folder that is not a Git repository the page says so instead of listing worktrees.

## Switching Worktrees

Pick a checkout under `Worktrees…` to choose which one Pi Web should use for new work in that project. The current one carries a check mark.

Switching worktrees affects:

- New sessions started from the sidebar.
- The file Explorer.
- File mentions inserted from the Explorer.

Existing sessions stay grouped under the same project. Opening an existing session moves the effective working directory back to that session's checkout.

A new session can also pick its checkout right above the message box. While a new chat is still empty, a small bar there shows its project and, at a repository root, its worktree. Choosing another one moves the new chat there, keeping what you have typed, attached images, and the model and reasoning level you picked (a model the other project does not offer goes back to automatic). It offers the same project and worktree menus as the sidebar's Files tab, with `Use default directory` and `Open another project...` for any other folder; the branch picker beside it removes a worktree checkout (see *Removing a Worktree*). A project's `+` in the sidebar starts the new chat in the worktree you are using for that project (or in the main checkout of another project); use the bar to pick a different one.

The project group's `⋯` menu also offers **Open in new tab**. It opens a new chat in the same directory the group's `+` would use, without switching the original browser tab or copying its conversation or draft. Merely opening the new tab does not create a session or send a prompt.

## Creating a Worktree

Choose `New worktree…` under `Worktrees…` and enter a branch name (local branches are suggested). In the desktop app this step opens the small menu page, since a native menu cannot take text.

Pi Web creates the checkout at:

```text
<repo>-worktrees/<branch>
```

For example, if the main checkout is:

```text
/Users/alex/Documents/Workspace/pi-web
```

and you create branch `codex/worktree-help`, the worktree is created under:

```text
/Users/alex/Documents/Workspace/pi-web-worktrees/codex-worktree-help
```

If the branch already exists, Pi Web adds a worktree for that branch. If it does not exist, Pi Web creates the branch from the current `HEAD`.

## Removing a Worktree

Remove a worktree from where you are already looking. The branch list above a new
composer puts a remove icon at the trailing edge of every branch row, immediately
before the new-worktree icon, and `Worktrees…` puts one beside every checkout (in the
desktop app, `Remove worktree` in that menu). A row whose branch has no worktree of its
own — and the branch the project's own folder holds — carries the icon greyed out: there
is nothing to remove, and Git is never asked.

**One icon, four states, and nothing ever pops out of the list.** The removal is asked,
confirmed, refused and run in the same slot, so no dialog is added to the menu and no
name in the list moves:

| The slot | What it means | The press does |
| --- | --- | --- |
| trash | nothing asked yet | arms the row (only one row is armed at a time) |
| check mark | the ask is armed | asks Git to remove the checkout, without force |
| question mark | Git refused: the checkout has changes, untracked files, or submodules | removes it with force |
| turning disc, switched off | the removal is running | nothing; it cannot be pressed twice |

Force discards uncommitted files in that checkout, so it is never reachable in one press:
the first press asks Git, and only Git's refusal turns the check mark into the question
mark. Escape, a click outside, or arming another row leaves the ask.

What a completed removal does, in order:

1. `git worktree remove` (with `--force` for the question mark).
2. The checkout's folder goes to the **system Trash** — not erased. Git deletes the folder
   it removes; for a checkout whose folder a running dev server has open, Git deregisters
   the worktree and cannot delete the folder, and the app moves what is left to the Trash.
   A folder the system will not take (another volume, a file held open) stays where it is
   and is named in the panel; the removal is never undone and Git is never asked again.
3. `git worktree prune` drops Git's record of the checkout, so the lists agree with disk.
4. The branch picker and the worktree list are re-read, from a folder that still exists:
   the composer moves off a checkout it has just deleted to the project's main checkout.

A refusal is Git's own sentence, shown in the panel: a folder in use, a folder not empty,
a path that is not a worktree of this repository. Nothing is deleted on a refusal.

Removing a worktree does not delete:

- The Git branch.
- Pi Web session history.
- The main checkout (its row carries the greyed icon).

## Sessions and Worktrees

Pi Web groups sessions by project root, so sessions from the main checkout and linked worktrees appear together.

Each session still remembers the working directory it was created with. That means:

- A session started in a worktree continues to use that worktree path.
- A session started in the main checkout continues to use the main checkout.
- If a worktree has been removed, old sessions from it stay visible under the project so you can still find the history.

## Development server ports across worktrees

Every checkout uses the same sequential development-port allocation. The launcher tries 30141 first, then 30142, 30143, 30144, and continues upward until it finds an available port. This applies equally to the main checkout and every linked worktree, so concurrent servers naturally move to the next free port instead of relying on path-derived port numbers.

Both `npm run dev`, `npm run web`, `npm start`, `npm run dev:lan`, `npm run start:lan` and the published `pi-web` command use the same resolver. The launcher prints the selected port; use that address rather than assuming a fixed one. When Next itself moves (a server took the port between the probe and the bind), the launcher prints the address Next is serving, not the one it asked for.

To choose a specific port, either pass the npm option directly or set `PI_WEB_PORT`:

```bash
npm run dev -p 30146
npm run dev -port 30146
npm run dev --port 30146
npm run dev -- --port 30146   # npm forwards the flag verbatim
npm run start -p 30146
PI_WEB_PORT=30155 npm run dev
```

npm rewrites these: `--port 30146`, `-port 30146` and `-p 30146` reach the launcher as the bare number `30146`, and `--port=30146` reaches it only as `npm_config_port=30146`. `bin/worktree-port.js` reads every shape, and `scripts/web-port-spellings.test.mjs` measures them against a real npm. The one spelling that cannot work is the glued `-p30166`: npm consumes the whole token and forwards nothing, so ask for `-p 30166`, `-p=30166`, `--port=30166` or `-- -p 30166`.

An explicit `-p` / `-port` / `--port` option takes precedence over `PI_WEB_PORT`; `PORT` remains supported as a compatibility fallback. An explicitly requested port is never silently changed: if it is occupied, startup fails with an actionable error. E2E harnesses that start isolated servers continue to use an OS-assigned ephemeral port (`-p 0`).

A checkout whose dependencies are not installed says so in one line (`npm ci` in that checkout) instead of Node's `Cannot find module '…/node_modules/next/dist/bin/next'`. `bin/next-launch.js` is the single place Next's CLI is located.

## Troubleshooting

**I do not see my worktrees.**
Open the `…` menu of the project's row and choose `Worktrees…`. A folder that is not a Git repository shows a hint instead of a list.

**A branch pushed elsewhere is missing.**
Under `Switch branch`, press the `↻` icon in the panel's top-right corner first; it runs `git fetch --prune` and refreshes the list.

**A branch cannot be added as a worktree.**
Git allows a branch to be checked out in only one worktree at a time. Switch to the existing worktree for that branch, or remove it first.

**A removed worktree still shows up in Git.**
Git can keep prunable worktree records after a checkout disappears. A removal in Pi Web ends with `git worktree prune`, and Pi Web filters prunable records out of the worktree list, so the branch picker and the Worktrees list read the checkouts that exist.

**The Explorer shows a different branch than the open chat.**
The Explorer follows the selected worktree. The chat follows the opened session. Click the session again to move the sidebar back to that session's checkout.
