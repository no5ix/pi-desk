import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * Escape, and who owns it.
 *
 * The app's global Escape stops the running agent (`handleGlobalEscape` in
 * `hooks/useKeyboardShortcuts.ts`), and its one rule is `event.defaultPrevented`: a key something
 * nearer already took is not the agent's too. A panel that closes on Escape and says nothing is
 * therefore a double action — dismiss the menu *and* stop a run — and in the right sidebar that
 * path is how a press of Escape ended with the dev overlay's `Runtime Canceled` /
 * `unhandledRejection: Canceled: Canceled`: the Stop request went into a run that cannot unwind
 * (`phase waiting_model, abort disabled`), the browser held the request until the page went away,
 * and WebKit cancelled it.
 *
 * Each assertion below names a surface that closes on Escape and the way it claims the key.
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const SURFACES = [
  // The Git view's context menus (the right sidebar) — the panel the report names.
  "../components/git/git-ui.tsx",
  // Every anchored menu in the app: the repository switcher, the pickers, the composer chips.
  "../hooks/useAnchoredMenu.ts",
  // The workspace search panel of the right sidebar.
  "../components/WorkspaceSearchPanel.tsx",
  // The open file's Find widget (the editor).
  // CodeEditor is not listed: Monaco owns Escape inside the editor (find widget,
  // suggestions), so there is no app handler to claim the key.
  // The conversation's Find, the composer's popups, the combobox.
  "../components/ConversationFind.tsx",
  "../components/ChatInput.tsx",
  "../components/AppCombobox.tsx",
  // The sidebar's rows, the file tree's menu, the branch navigator, the project pickers.
  "../components/SessionSidebar.tsx",
  "../components/FileTreeMenu.tsx",
  "../components/BranchNavigator.tsx",
  "../components/ProjectPicker.tsx",
  "../components/DirectoryPicker.tsx",
  // The Artifacts page and the header's tip.
  "../components/artifacts/ArtifactsView.tsx",
];

test("every surface that closes on Escape claims the key", () => {
  // The claim is the same one the global Esc reads: the key is marked handled (`preventDefault`,
  // through `takeEscape` for a menu), or the listener stops propagation on the window — the two
  // ways the app says a key is taken. A surface that only closes gives the app a double action:
  // dismiss the panel *and* stop a run.
  for (const path of SURFACES) {
    const source = read(path);
    const handlers = [...source.matchAll(/key === "Escape"/g)];
    assert.ok(handlers.length > 0, `${path}: a surface the test names has no Escape handler to check`);
    for (const match of handlers) {
      const window = source.slice(match.index, match.index + 420);
      const claims = /takeEscape\(|preventDefault\(\)|stopPropagation\(\)/.test(window);
      assert.ok(claims, `${path}:${source.slice(0, match.index).split("\n").length}: the Escape that closes this surface marks the key taken`);
    }
  }
});

test("the global Escape answers a rejected stop instead of leaking it", () => {
  const shortcuts = read("../hooks/useKeyboardShortcuts.ts");
  // The handlers registered here are `async` in practice, so the rejection of a stop request
  // arrives at a promise nobody holds. It must be received and named, in the same place.
  assert.match(shortcuts, /const outcome: unknown = globalAbortHandler\(\);[\s\S]*?outcome\.catch\([\s\S]*?console\.error/, "the rejected stop is caught and reported where the key was taken");
  assert.match(shortcuts, /catch \(error\) \{\s*console\.error/, "and a handler that throws is reported too");
});

test("a read whose answer is only shown leaves no rejection behind", () => {
  // `useProjectBranch` is a display hook: its request chain ends in `setIdentity`, and a chain
  // ending in a `then` has nobody left to receive a rejection. The worktree read that powers the
  // branch chip is one of the requests the page drops when it goes away.
  const branch = read("../hooks/useProjectBranch.ts");
  assert.match(
    branch,
    /\.catch\(\(\) => NO_IDENTITY\)\s*\.then\(\(value\) => \{[\s\S]*?\}\)\s*(?:\/\/[^\n]*\n\s*)*\.catch\(\(\) => undefined\);/,
    "the chain's tail is caught: a render failure is the shell's to report, not an unhandledRejection",
  );
  // The branch label's two reads are `void`-called at three sites, and each of them renders.
  const tails = (branch.match(/void (?:loadProjectBranch|refreshProjectBranch)\(cwd\)\.then\(apply\)\.catch\(\(\) => undefined\);/g) ?? []).length;
  assert.equal(tails, 2, "every branch read that ends in a render ends in a catch");
});

test("Stop asks for the abort with a deadline", () => {
  const session = read("../hooks/useAgentSession.ts");
  const seam = read("../lib/fetch-timeout.ts");
  // A Stop the reader pressed is a request the reader is waiting on: an unbounded one is held by
  // the browser for the whole stall, then cancelled at the page's death — the `Canceled` above.
  assert.match(
    session,
    /await fetchWithDeadline\(\s*`\/api\/agent\/\$\{encodeURIComponent\(sid\)\}`,\s*STOP_REQUEST_TIMEOUT_MS,[\s\S]{0,240}body: JSON\.stringify\(\{ type: "abort", \.\.\.\(clientRunId \? \{ clientRunId \} : \{\}\) \}\)/,
    "Stop goes through the deadline, not a bare fetch",
  );
  assert.match(session, /isRequestTimeout\(e\) \? t\("chat\.stopStalled"\) : t\("chat\.stopFailed"\)/, "and the reader is told which of the two happened");
  assert.match(seam, /export const STOP_REQUEST_TIMEOUT_MS = 20_000;/, "the deadline is named in the seam that owns deadlines");
});
