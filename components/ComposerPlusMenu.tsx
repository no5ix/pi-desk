"use client";

// Fork-owned: the composer's `+` — the one control that carries everything that is not
// typing, on every tier (the phone's row and the desktop's). Attach, the model, the
// reasoning level, the tool preset, the session's own switches and the side chat used to
// sit in the card's row beside the text (and behind a second "More" button); the row has
// room for the prompt, one control and Send, so they live here, and the row keeps one
// line while the prompt is one line.
//
// The panel is the composer's hub: its rows name the controls and carry the value each is
// at, and the lists (the model picker, the levels, the presets, the automation switches) are
// the same rows the desktop menus show — this component hosts them, it never redraws them
// (components/ModelSelector.tsx `ModelSelectorList`, components/ComposerReasoningRows.tsx,
// components/ComposerToolPresetRows.tsx, components/SessionAutomationMenu.tsx
// `SessionAutomationRows`).
//
// While the session is compacting, the `+` breathes (app/native-theme.css) and its first
// row stops the compaction: the run has to be reachable from the one control that is always
// in the row, because the row no longer carries the stop button.
//
// ChatInput (upstream-owned) keeps the open state and the ref — its one outside-click
// handler closes every composer menu — and mounts this.

import { useEffect, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { useI18n } from "@/hooks/useI18n";
import { usePopTransition } from "@/hooks/usePopTransition";
import type { SessionAutomation, SessionAutomationChange } from "@/hooks/useSessionAutomation";
import {
  chooseMenuVerticalPlacement,
  COMPOSER_PLUS_MENU_WIDTH,
  composerMenuPanelCapPx,
  composerPanelAnchoring,
  getDownwardMenuMaxHeight,
  getUpwardMenuMaxHeight,
  getVisibleBottomBoundary,
  getVisibleTopBoundary,
  upwardMenuMaxHeightCss,
} from "@/lib/composer-panel-placement";
import type { ThinkingLevelChoice } from "@/lib/composer-option-data";
import type { ToolPreset } from "@/lib/tool-presets";
import { ComposerReasoningRows } from "./ComposerReasoningRows";
import { ComposerToolPresetRows } from "./ComposerToolPresetRows";
import { ModelSelectorList, type ModelSelectorOption } from "./ModelSelector";
import { SessionAutomationRows } from "./SessionAutomationMenu";
import { SendLaterRows } from "./ComposerSendLater";
import { SideChatPlusIcon } from "./SideChatIcon";

/** The hub page, or the page a row opened. */
export type ComposerPlusPage = "root" | "model" | "reasoning" | "tools" | "session" | "send-later";

/** The composer popovers' gap above the control they hang from. */
const PLUS_MENU_GROW_GAP = 6;

export interface ComposerPlusMenuProps {
  /** ChatInput's outside-click handler and keyboard navigation are keyed on this. */
  menuRef: RefObject<HTMLDivElement | null>;
  open: boolean;
  onOpenChange: (update: (open: boolean) => boolean) => void;
  /** Opens the composer's hidden file input. */
  onAttach: () => void;
  attachLabel: string;
  /** Attachments are already picked: the row says so. */
  attachActive?: boolean;
  /** While a run streams, the row that sends the draft to a side chat: the composer's
   *  own bubble, which used to ride the row beside Send, where there is no room for it. */
  sideChat?: ComposerPlusSideChat | null;
  isCompacting: boolean;
  summarizationRetry?: { attempt: number; maxAttempts: number } | null;
  onAbortCompaction?: () => void;
  /** A manual compaction can start now (idle, and the session can be compacted). */
  onCompact?: () => void;
  model?: ComposerPlusModel | null;
  reasoning?: ComposerPlusReasoning | null;
  tools?: ComposerPlusTools | null;
  session?: ComposerPlusSession | null;
  /** Send Later: the moment the prompt waits for, chosen on its own page. */
  sendLater?: ComposerPlusSendLater | null;
  /** Open on a page rather than the hub (the composer's Send Later pill opens its own). */
  openPage?: ComposerPlusPage | null;
}

interface ComposerPlusSendLater {
  label: string;
  /** The moment's label, printed in the hub's row while one is armed. */
  value?: string;
  at: number | null;
  onAtChange: (at: number | null) => void;
  onOpen: () => void;
  locale?: string;
  /** The box cannot schedule (no folder to run in): the row stays quiet. */
  disabled?: boolean;
}

interface ComposerPlusModel {
  options: ModelSelectorOption[];
  value?: { provider: string; modelId: string } | null;
  onPick: (provider: string, modelId: string) => void;
  /** The model's name, printed in the hub's row. */
  label: string;
  /** A switch is in flight: the row locks and spins until the new model lands. */
  busy?: boolean;
  emptyLabel?: string;
  defaultValue?: { provider: string; modelId: string } | null;
  onSetDefault?: (provider: string, modelId: string) => void;
}

interface ComposerPlusReasoning {
  availableLevels?: readonly string[] | null;
  resolvedLevel: string | null;
  isAuto: boolean;
  levelMap?: Record<string, string | number | null> | null;
  onPick: (level: ThinkingLevelChoice) => void;
  /** The settings' default level; "auto" is never a default (it means "ask the
      model"), so the callback takes the levels that can be stored. */
  onSetDefault?: (level: Exclude<ThinkingLevelChoice, "auto">) => void;
  savedDefault?: string | null;
  label: string;
  /** Under the levels: the chat-only workspace's block, the same rows the desktop menu shows. */
  footer?: ReactNode;
}

interface ComposerPlusTools {
  current: ToolPreset;
  onPick: (preset: ToolPreset) => void;
  label: string;
}

interface ComposerPlusSession {
  automation?: SessionAutomation;
  onSetAutomation?: (change: SessionAutomationChange) => void;
}
interface ComposerPlusSideChat {
  label: string;
  /** No draft, or attached images: `/side` takes text alone, so the row stays quiet. */
  disabled: boolean;
  onSelect: () => void;
}

const ICON = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export function ComposerPlusMenu({
  menuRef, open, onOpenChange, onAttach, attachLabel, attachActive, sideChat,
  isCompacting, summarizationRetry, onAbortCompaction, onCompact,
  model, reasoning, tools, session, sendLater, openPage,
}: ComposerPlusMenuProps) {
  const { t } = useI18n();
  const [page, setPage] = useState<ComposerPlusPage>("root");
  // The sub-page is mounted by the click that opens it, so it has no painted
  // starting box to transition from (the branch menu's new-worktree form,
  // components/ProjectContextMenu.tsx): its first frame carries `is-entering`
  // beside the box with no transition, the next frame drops the class, and the
  // page's own transition carries it in.
  const [subEntered, setSubEntered] = useState(false);
  useEffect(() => {
    if (page === "root") {
      setSubEntered(false);
      return;
    }
    const frame = window.requestAnimationFrame(() => setSubEntered(true));
    return () => window.cancelAnimationFrame(frame);
  }, [page]);
  // The model page's filter lives in the page heading's row (app/native-theme.css
  // `.composer-plus-page-head--model`), so its text is the host's, not the list's.
  const [modelFilter, setModelFilter] = useState("");
  // A caller can open the panel on one page: the pill above the composer is the moment,
  // so pressing it goes to the moment's page. The panel's own `+` press and every close
  // keep the hub as the page, so this never strands the reader on a sub-page.
  useEffect(() => {
    if (open && openPage) setPage(openPage);
  }, [open, openPage]);
  const close = () => {
    onOpenChange(() => false);
    setPage("root");
    setModelFilter("");
  };
  // The hub's panel holds its node for the shared exit, like every other popup.
  const pop = usePopTransition(open);
  const compactingTitle = t("chat.stopCompaction")
    + (summarizationRetry ? ` · ${t("chat.compactingRetry", { attempt: summarizationRetry.attempt, max: summarizationRetry.maxAttempts })}` : "");

  // The room on each side of the `+`, re-measured while the panel is open, and the side the
  // panel shows on. Read from the button (not from the panel), so the height the panel is
  // given never feeds back into the measurement; the observers re-run it when the row above
  // the composer, the window, the keyboard, or the chat's scroll moves that room — the
  // composer in a prompt's own row sits wherever that prompt is in the list, so its room is
  // not known at open alone: a row near the top of the list has no room above, and the hub
  // opens downward there instead of becoming an unreachable sliver.
  const [placement, setPlacement] = useState<{ side: "up" | "down"; space: number | null }>({
    side: "up",
    space: null,
  });
  useLayoutEffect(() => {
    if (!open) {
      setPlacement((current) => (current.side === "up" && current.space === null
        ? current
        : { side: "up", space: null }));
      return;
    }
    const anchor = menuRef.current;
    if (!anchor) return;
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const rect = anchor.getBoundingClientRect();
      // The panel's bottom edge sits PLUS_MENU_GROW_GAP above the `+`'s top edge (up), and
      // its top edge the same gap below the button's bottom edge (down).
      const above = getUpwardMenuMaxHeight(rect.top - PLUS_MENU_GROW_GAP, getVisibleTopBoundary(anchor));
      const below = getDownwardMenuMaxHeight(rect.bottom + PLUS_MENU_GROW_GAP, getVisibleBottomBoundary(anchor));
      const side = chooseMenuVerticalPlacement(
        above,
        below,
        composerMenuPanelCapPx(window.visualViewport?.height ?? window.innerHeight),
      );
      const next = side === "down" ? below : above;
      setPlacement((current) => (current.side === side && current.space === next
        ? current
        : { side, space: next }));
    };
    const schedule = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(anchor);
    if (anchor.parentElement) observer?.observe(anchor.parentElement);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      observer?.disconnect();
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, [open, menuRef]);

  return (
    <div ref={menuRef} className="composer-plus-anchor">
      <button
        type="button"
        className="native-toolbar-button composer-plus-button"
        data-compacting={isCompacting ? "true" : undefined}
        // The `+` is the row's only control besides Send, so it is the one that says a
        // compaction is running: the button breathes (app/native-theme.css) and its label
        // names the run for the accessibility tree.
        title={isCompacting ? compactingTitle : t("chat.composerPlus")}
        aria-label={isCompacting ? compactingTitle : t("chat.composerPlus")}
        aria-haspopup="menu"
        aria-expanded={open}
        data-active={attachActive ? "true" : undefined}
        onClick={() => {
          setPage("root");
          setModelFilter("");
          onOpenChange((v) => !v);
        }}
      >
        {/* 16px, the wide tier's glyph: the prompt's first character stands on the glyph's
            left edge (app/native-theme.css aligns the two from the disc and this size). */}
        <svg {...ICON} width={16} height={16} aria-hidden="true">
          <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>
      {pop.mounted && (() => {
        const anchor = menuRef.current;
        // The composer's vertical rule, the same one the project chip's list uses: a menu
        // that grows up is capped to the space above the `+`, down to the chat column's
        // top and the app topbar's bottom, and that space is a limit and never a floor.
        // The page's own viewport is the short one on a phone (`60vh` reads the tall layout
        // viewport), so the measured cap is what keeps every row under the header. And when
        // the room above cannot fit the panel and the side below has more — the composer in
        // a prompt's own row near the top of the list — the panel hangs **below** the `+`,
        // capped by the same rule read from the bottom boundary (`placement`, measured above).
        const anchoring = composerPanelAnchoring(anchor, COMPOSER_PLUS_MENU_WIDTH(window.innerWidth), { alignLeft: true });
        return (
          <div
            className={`native-popover app-menu composer-plus-menu${pop.className}`}
            data-placement={placement.side}
            style={{
              position: "absolute",
              ...(placement.side === "down"
                ? { top: `calc(100% + ${PLUS_MENU_GROW_GAP}px)` }
                : { bottom: `calc(100% + ${PLUS_MENU_GROW_GAP}px)` }),
              ...(anchoring ? { left: anchoring.left, width: anchoring.width } : { left: 0 }),
              zIndex: 100,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              maxHeight: upwardMenuMaxHeightCss(placement.space),
            }}
          >
            {/* The hub and its sub-pages stack in one clipping box, the design of
                the branch menu's list → new-worktree form (components/ProjectContextMenu.tsx,
                `.sidebar-project-context-menu-pages`): the hub page is the box's
                content, the opened page covers it, the hub slides 16px away and
                fades while the opened page slides in from the right. */}
            <div className="composer-plus-pages" data-page={page}>
              <div className="composer-plus-page is-root" inert={page !== "root"}>
                <div className="composer-plus-list" role="menu" aria-label={t("chat.composerPlus")}>
                {isCompacting && onAbortCompaction && (
                  <PlusRow
                    danger
                    icon={<svg {...ICON} width={14} height={14}><rect x="3" y="3" width="18" height="18" rx="2" /><rect x="9" y="9" width="6" height="6" fill="currentColor" stroke="none" /></svg>}
                    iconBreathing
                    label={t("chat.compacting")}
                    value={summarizationRetry ? `${summarizationRetry.attempt}/${summarizationRetry.maxAttempts}` : undefined}
                    onSelect={() => { onAbortCompaction(); close(); }}
                  />
                )}
                <PlusRow
                  active={attachActive}
                  icon={<svg {...ICON}><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a3 3 0 0 1 4.24 4.24l-9.2 9.19a1 1 0 0 1-1.41-1.41l8.49-8.49" /></svg>}
                  label={attachLabel}
                  onSelect={() => { onAttach(); close(); }}
                />
                {sideChat && (
                  <PlusRow
                    disabled={sideChat.disabled}
                    icon={<SideChatPlusIcon size={16} strokeWidth={1.75} />}
                    label={sideChat.label}
                    onSelect={() => { sideChat.onSelect(); close(); }}
                  />
                )}
                {sendLater && (
                  // Send Later: the prompt goes in the box as it always does, and the send
                  // waits for the moment chosen here. Any conversation takes it — a running,
                  // completed, brand new, or not-yet-created session — because the moment is
                  // what is scheduled, not the conversation's state.
                  <PlusRow
                    active={sendLater.at !== null}
                    disabled={sendLater.disabled}
                    icon={<svg {...ICON}><circle cx="12" cy="12" r="9" /><polyline points="12 7 12 12 15.5 14" /></svg>}
                    label={sendLater.label}
                    value={sendLater.value}
                    onSelect={() => { sendLater.onOpen(); setPage("send-later"); }}
                  />
                )}
                {model && (
                  <PlusRow
                    disabled={model.busy}
                    busy={model.busy}
                    icon={<svg {...ICON}><rect x="4" y="4" width="16" height="16" rx="2" /><rect x="9" y="9" width="6" height="6" /><line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" /><line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" /><line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" /><line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" /></svg>}
                    label={t("chat.composerPlusModel")}
                    value={model.label}
                    onSelect={() => setPage("model")}
                  />
                )}
                {reasoning && (
                  <PlusRow
                    icon={<svg {...ICON}><line x1="4" y1="7" x2="14" y2="7" /><line x1="18" y1="7" x2="20" y2="7" /><circle cx="16" cy="7" r="2" /><line x1="4" y1="17" x2="6" y2="17" /><line x1="10" y1="17" x2="20" y2="17" /><circle cx="8" cy="17" r="2" /></svg>}
                    label={t("chat.reasoningHeading")}
                    value={reasoning.label}
                    onSelect={() => setPage("reasoning")}
                  />
                )}
                {tools && (
                  <PlusRow
                    icon={<svg {...ICON}><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" /></svg>}
                    label={t("chat.toolsHeading")}
                    value={tools.label}
                    onSelect={() => setPage("tools")}
                  />
                )}
                {session && (session.automation || onCompact) && (
                  <PlusRow
                    icon={<svg {...ICON}><path d="M13 2 4.5 13.5H12L11 22l8.5-11.5H12L13 2Z" /></svg>}
                    label={t("chat.sessionAutomation")}
                    onSelect={() => setPage("session")}
                  />
                )}
              </div>
              </div>
              {page !== "root" && (
                <div className={`composer-plus-page is-sub${subEntered ? "" : " is-entering"}`}>

                <div className={`composer-plus-page-head${page === "model" ? " composer-plus-page-head--model" : ""}`}>
                  <button type="button" className="composer-menu-row composer-plus-back" onClick={() => { setPage("root"); setModelFilter(""); }}>
                    <svg {...ICON} width={14} height={14} aria-hidden="true"><polyline points="15 18 9 12 15 6" /></svg>
                    <span style={{ flex: 1 }}>
                      {page === "model" ? t("chat.composerPlusModel")
                        : page === "reasoning" ? t("chat.reasoningHeading")
                        : page === "tools" ? t("chat.toolsHeading")
                        : page === "send-later" ? t("chat.sendLater")
                        : t("chat.sessionAutomation")}
                    </span>
                  </button>
                  {page === "model" && model && (
                    <label className="composer-plus-model-filter">
                      <span className="composer-plus-model-filter-icon" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z" />
                          <path d="m21 21-4.35-4.35" />
                        </svg>
                      </span>
                      <input
                        className="composer-plus-model-filter-input"
                        type="text"
                        value={modelFilter}
                        onChange={(event) => setModelFilter(event.target.value)}
                        aria-label={t("chat.filterModels")}
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </label>
                  )}
                </div>
                <div className="composer-plus-list">
                  {page === "model" && model && (
                    <ModelSelectorList
                      options={model.options}
                      value={model.value}
                      onPick={(provider, modelId) => { model.onPick(provider, modelId); close(); }}
                      emptyLabel={model.emptyLabel}
                      defaultValue={model.defaultValue}
                      onSetDefault={model.onSetDefault}
                      filter={modelFilter}
                      onFilterChange={setModelFilter}
                    />
                  )}
                  {page === "reasoning" && reasoning && (
                    <ComposerReasoningRows
                      availableLevels={reasoning.availableLevels}
                      resolvedLevel={reasoning.resolvedLevel}
                      isAuto={reasoning.isAuto}
                      levelMap={reasoning.levelMap}
                      savedDefault={reasoning.savedDefault}
                      onSetDefault={reasoning.onSetDefault}
                      onPick={(level) => { reasoning.onPick(level); setPage("root"); }}
                      footer={reasoning.footer}
                    />
                  )}
                  {page === "tools" && tools && (
                    <ComposerToolPresetRows
                      current={tools.current}
                      onPick={(preset) => { tools.onPick(preset); setPage("root"); }}
                    />
                  )}
                  {page === "send-later" && sendLater && (
                    <SendLaterRows
                      at={sendLater.at}
                      locale={sendLater.locale}
                      onChange={sendLater.onAtChange}
                      onClose={close}
                    />
                  )}
                  {page === "session" && session && (
                    <SessionAutomationRows
                      automation={session.automation}
                      onSetAutomation={session.onSetAutomation}
                      onCompact={onCompact}
                      onClose={close}
                    />
                  )}
                </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
}

/** One hub row: the control's glyph, its name, the value it is at, and the page it opens. */
function PlusRow({
  icon,
  iconBreathing,
  busy,
  label,
  value,
  active,
  danger,
  disabled,
  onSelect,
}: {
  icon: ReactNode;
  /** While a compaction runs, the row's glyph breathes on the `+` disc's rhythm. */
  iconBreathing?: boolean;
  /** The row's work is in flight (a model switch): locked, spinning, named as switching. */
  busy?: boolean;
  label: string;
  value?: string;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className="composer-plus-row"
      data-active={active ? "true" : undefined}
      data-danger={danger ? "true" : undefined}
      disabled={disabled}
      aria-busy={busy || undefined}
      title={busy ? `${value ?? label} — Switching model` : value ? `${label}: ${value}` : label}
      onClick={onSelect}
    >
      <span className="composer-plus-row-icon" data-breathing={iconBreathing ? "true" : undefined} data-busy={busy ? "true" : undefined} aria-hidden="true">{icon}</span>
      <span className="composer-plus-row-label">{label}</span>
      {value && <span className="composer-plus-row-value">{value}</span>}
    </button>
  );
}
