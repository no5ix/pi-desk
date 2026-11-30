"use client";

import { useEffect } from "react";

// ---------------------------------------------------------------------------
// Module-level registry — ChatWindow registers the abort handler here so that
// the global Esc listener in AppShell can call it without prop-drilling.
// ---------------------------------------------------------------------------
let globalAbortHandler: (() => void) | null = null;

/**
 * Register (or clear) the abort handler for the global Esc shortcut.
 * Call this from ChatWindow whenever agentRunning or handleAbort changes.
 */
export function registerAbortHandler(handler: (() => void) | null): void {
  globalAbortHandler = handler;
}

/**
 * A panel that took Escape: its own close, on its own surface, is the whole key.
 *
 * A Git context menu, an anchored picker, a find widget: closing one of those is what the reader
 * asked for, and the app's global Esc must not also stop a run behind the panel. The global
 * listener's rule is `event.defaultPrevented` — "something nearer handled this" — so a handler
 * that closes something has to say so, and a handler that closes something and stays silent stops
 * the agent as a side effect. It did: an Esc in the right sidebar closed the Git menu, sent
 * `POST /api/agent/<id> {type:"abort"}` into a run that cannot be aborted, and the pool that
 * request was sitting in produced the browser's `Canceled` rejection.
 */
/**
 * The rule every panel uses: a key it has consumed is marked handled, so the app's global Esc
 * (`handleGlobalEscape`) sees `defaultPrevented` and leaves the run alone. A React synthetic event
 * and a DOM event both answer to it — the seam needs only `preventDefault`.
 */
export function takeEscape(event: { preventDefault(): void }): void {
  event.preventDefault();
}

/**
 * The global Esc shortcut: stops the running agent, unless the key belongs to
 * something else. Typed into a textarea or input, it is that field's (ChatInput
 * has its own Esc logic). Marked handled already (`defaultPrevented`), it was
 * something nearer's: Settings, a menu or a viewer that closed on it. Those
 * listen on `document` or below and run before this one on `window`, and
 * closing them must not stop a run as well. Returns whether it stopped the
 * agent.
 */
export function handleGlobalEscape(event: KeyboardEvent): boolean {
  if (event.key !== "Escape" || event.defaultPrevented || !globalAbortHandler) return false;

  const tag = (event.target as HTMLElement | null)?.tagName;
  // Let textarea/input handle Esc internally (ChatInput menus / stop).
  if (tag === "TEXTAREA" || tag === "INPUT") return false;

  event.preventDefault();
  // The handler is `() => void`, and every handler registered here is in fact `async`: a stop
  // request that rejects is its caller's report to make, and a promise nobody holds turns into
  // the browser's `unhandledRejection` — the dev overlay's `Canceled: Canceled`. The call stays
  // synchronous (a stop that arrives a microtask late is a stop that arrived late), and only the
  // rejection is swallowed here: the handler owns the words the reader sees.
  try {
    const outcome: unknown = globalAbortHandler();
    if (outcome instanceof Promise) {
      outcome.catch((error: unknown) => {
        // The handler owns the reader's words; this is the channel for what it did not report.
        // Swallowed in silence, a Stop that fails is invisible — and the rejection, left
        // unhandled, is what the dev overlay prints as `Canceled: Canceled`.
        console.error("[pi-web] the Escape stop failed:", error instanceof Error ? error.message : error);
      });
    }
  } catch (error) {
    console.error("[pi-web] the Escape stop threw:", error instanceof Error ? error.message : error);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Hook: global keyboard shortcuts
// ---------------------------------------------------------------------------

interface UseGlobalKeyboardShortcutsOptions {
  /** Called when ⌘N (macOS) / Ctrl+N is pressed. Receives current cwd. */
  onNewSession?: (cwd: string) => void;
  /** The currently selected project directory (sidebar cwd). */
  activeCwd?: string | null;
  /** Called by \\ to close the preview panel and return focus to the composer. */
  onCloseRightPanel?: () => void;
  /** Called by ⌘, (macOS) / Ctrl+, to open Settings. */
  onOpenSettings?: () => void;
  /** Called by ⌘/ (macOS) / Ctrl+/ to show the shortcut reference. */
  onShortcutHelp?: () => void;
  /** Called by ⌘B / Ctrl+B; browsers keep their own Cmd/Ctrl+B on macOS. */
  onToggleSidebar?: () => void;
  /** Called by ⌘L / Ctrl+L; browsers reserve the macOS Cmd+L variant. */
  onFocusComposer?: () => void;
  /** Called by ⌥⇧F (macOS) / Alt+Shift+F: search the workspace's files. */
  onOpenWorkspaceSearch?: () => void;
}

/**
 * ⌘, / Ctrl+, opens Settings, the shortcut every desktop app's preferences use.
 * The macOS menu bar already binds ⌘, (src-tauri/src/shell/macos_menu.rs); this
 * covers Windows, Linux and the browser. Returns whether it took the key.
 */
export function handleOpenSettingsShortcut(event: KeyboardEvent, onOpenSettings: (() => void) | undefined): boolean {
  if (event.key !== "," || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  if (event.defaultPrevented || !onOpenSettings) return false;
  event.preventDefault();
  onOpenSettings();
  return true;
}

/** Shortcuts that behave like desktop accelerators: primary modifier required. */
export function handleShortcutActivation(event: KeyboardEvent, key: string): boolean {
  return event.key === key
    && (event.metaKey || event.ctrlKey)
    && !event.shiftKey
    && !event.altKey
    && !event.defaultPrevented;
}

/**
 * ⌥⇧F (macOS) / Alt+Shift+F: search the workspace's files — Option/Alt and Shift, and
 * nothing else. Plain ⌘F / Ctrl+F belongs to the open file's own Find widget (Monaco's),
 * and the workspace search deliberately does not also answer ⌘⇧F: sitting one keypress
 * from the editor's Find is how a file stops being searchable, so the workspace search
 * asks for the one modifier pair no editor accelerator of ours uses and asks for no
 * primary key. Returns whether it took the key.
 *
 * The letter is matched on `event.code`, not `event.key`: with Option held, macOS
 * reports the *typed* character, and ⌥⇧F on a US layout is `ﬁ` — a `key`-only match
 * never fires on the machine the shortcut is for.
 */
export function handleWorkspaceSearchShortcut(event: KeyboardEvent, onOpenWorkspaceSearch: (() => void) | undefined): boolean {
  const isF = event.code === "KeyF" || event.key.toLowerCase() === "f";
  if (!isF || !event.shiftKey || !event.altKey || event.metaKey || event.ctrlKey) return false;
  if (event.defaultPrevented || !onOpenWorkspaceSearch) return false;
  event.preventDefault();
  onOpenWorkspaceSearch();
  return true;
}

/**
 * Register global keyboard shortcuts for the application.
 *
 * Shortcuts handled here:
 *   Esc              – stop the running agent (via module-level abort handler)
 *   ⌘N / Ctrl+N      – create a new session in the active project directory
 *                      (Ctrl+Alt+N still works for backwards familiarity)
 *   ⌘, / Ctrl+,      – open Settings at the last section
 *   ⌘/ / Ctrl+/      – show keyboard shortcuts
 *   ⌘B  / Ctrl+B     – toggle the sidebar (non-macOS browsers may reserve it)
 *   ⌘L  / Ctrl+L     – focus the composer (macOS browsers may reserve it)
 *   ⌥⇧F / Alt+Shift+F – search the workspace's files (plain ⌘F is the open
 *                      file's own Find widget, and a bare ⌘⇧F sits one keypress from
 *                      it, so the workspace search takes Option/Alt and Shift and no
 *                      primary key). A focused Monaco that answers its own
 *                      `Shift+Alt+F` (Format Document) has already prevented the key,
 *                      and a key something nearer took stays there — so the editor
 *                      keeps its formatter and every other surface gets the search.
 *
 * Note: Esc inside <textarea> or <input> is deliberately NOT handled here.
 * ChatInput manages its own Esc logic (closing slash / @ file menus, stopping
 * the agent when no menu is open) because it needs intimate knowledge of menu
 * state that is local to that component. Nor is an Esc something nearer
 * already handled (see `handleGlobalEscape()`).
 */
export function useGlobalKeyboardShortcuts(
  options: UseGlobalKeyboardShortcutsOptions,
): void {
  const {
    onNewSession,
    activeCwd,
    onCloseRightPanel,
    onOpenSettings,
    onShortcutHelp,
    onToggleSidebar,
    onFocusComposer,
    onOpenWorkspaceSearch,
  } = options;

  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      // ---- Esc: stop agent ----
      if (e.key === "Escape") {
        handleGlobalEscape(e);
        return;
      }

      // ---- Cmd/Ctrl+\: hide the preview and go back to the conversation ----
      if (
        handleShortcutActivation(e, "\\")
        && onCloseRightPanel
      ) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName;
        const composing = target?.isContentEditable;
        const insideComposer = Boolean(target?.closest?.(".chat-input-shell"));
        if (!insideComposer && !composing && tag !== "TEXTAREA" && tag !== "INPUT" && tag !== "SELECT") {
          e.preventDefault();
          onCloseRightPanel();
        }
      }

      if (handleOpenSettingsShortcut(e, onOpenSettings)) return;

      // ---- Option/Alt+Shift+F: search the workspace's files ----
      if (handleWorkspaceSearchShortcut(e, onOpenWorkspaceSearch)) return;

      if (handleShortcutActivation(e, "/") && onShortcutHelp) {
        e.preventDefault();
        onShortcutHelp();
        return;
      }

      if (handleShortcutActivation(e, "b") && onToggleSidebar) {
        e.preventDefault();
        onToggleSidebar();
        return;
      }

      if (handleShortcutActivation(e, "l") && onFocusComposer) {
        e.preventDefault();
        onFocusComposer();
        return;
      }

      // ---- ⌘N / Ctrl+N: new session ----
      // Note: regular browsers reserve ⌘N/Ctrl+N for "new window"; this works
      // in the desktop (Tauri) build where the page receives the event.
      if (e.key.toLowerCase() === "n" && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
        if (!activeCwd || !onNewSession) return;
        e.preventDefault();
        onNewSession(activeCwd);
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    activeCwd,
    onFocusComposer,
    onNewSession,
    onCloseRightPanel,
    onOpenSettings,
    onShortcutHelp,
    onToggleSidebar,
    onOpenWorkspaceSearch,
  ]);
}
