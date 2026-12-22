"use client";

/**
 * The Resource Management Dashboard.
 *
 * A page of the app's own making: it opens from the sidebar row under Artifacts, it is
 * `?view=resources` in the URL, it mounts and unmounts exactly as the Artifacts page does, and it
 * closes to the conversation it was opened over. It owns no route of its own and no navigation
 * abstraction: `WorkspaceView` gained one member.
 *
 * What it shows is what this app can actually measure, in the process that measures it:
 *
 *  - **System memory** — total, and the used/available pair on Linux only. On macOS the used/free
 *    figures are printed as *not collected*, with the reason. The app's process bytes are never
 *    painted as the machine's.
 *  - **The Next.js (web) process** — the counters `lib/server-memory.ts` samples, plus its history.
 *  - **The Pi runtime process** — a *separate* process, read over its own `runtime.memory` socket
 *    method. The web process's `process.memoryUsage()` contains none of it, so the two never merge
 *    into a total.
 *  - **Connections, buffers, caches** — the SSE registries, the backpressure thresholds the app
 *    enforces, the stores its pressure valve may release.
 *  - **Editors and models** — read in the page, because Monaco's model registry is a browser
 *    registry and the server has no model to count.
 *
 * Every figure states its provenance: measured, estimated (a store's own byte proxy), partial (a
 * walk that stopped at a bound), or unavailable. A metric the app does not collect is a dash with a
 * reason, never a zero. Pressure is classified in `lib/resource-monitor/thresholds.ts` — the cards
 * render the level and the sentence naming which resource tripped, and no card compares a number
 * to a threshold of its own.
 *
 * The page costs nothing when it is closed: the polling timer, the in-flight request and the
 * listeners belong to `useResourceMonitor`, and its cleanup runs on unmount. While it is open, the
 * header's **Stop** switch is the reader's own control over that polling: it silences the timer and
 * keeps every figure on screen — the header's stamp reads *paused* and the switch's word becomes
 * *Resume* — and the same switch starts the polling again. Stopping the meters is not leaving the page
 * — the page is left the way every page of this row is left, by the sidebar row and by picking a
 * conversation.
 *
 * The header's control block is a box the content never resizes: the rows sit in a box whose edges
 * come from the page's own padding and its reserved scrollbar gutter, so opening the page (whose
 * content grows the moment the first sample lands) never steps the controls sideways.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useElapsedSince } from "@/hooks/useElapsedSince";
import { AppSelect } from "@/components/AppSelect";
import { ResourceGlyph } from "./ResourceGlyph.tsx";
import {
  RESOURCE_RANGES,
  type PressureLevel,
  type ResourceSnapshotResponse,
} from "@/lib/resource-monitor/protocol.ts";
import { RESOURCE_STALE_AFTER_MS, useResourceMonitor } from "@/hooks/useResourceMonitor.ts";
import { ResourceBar, ResourceCardHead, ResourceMetric, ResourceRow, ResourceUnavailable } from "./ResourceCards.tsx";
import { ResourceArchitecture } from "./ResourceArchitecture.tsx";
import { ResourceChart, type ChartSeries } from "./ResourceChart.tsx";
import { formatBytes, formatCount, formatDuration, formatMegabytes, formatTime } from "./resource-format.ts";

const SERIES_COLORS = {
  webRss: "var(--res-series-web-rss)",
  webHeap: "var(--res-series-web-heap)",
  webExternal: "var(--res-series-web-external)",
  runtimeRss: "var(--res-series-runtime-rss)",
  systemUsed: "var(--res-series-system-used)",
} as const;

/** The level a card wears, taken from the monitor's own reasons for the metrics it owns. */
function levelFor(snapshot: ResourceSnapshotResponse, prefix: string): PressureLevel {
  const reasons = snapshot.pressure.reasons.filter((reason) => reason.metric.startsWith(prefix));
  if (reasons.some((reason) => reason.level === "critical")) return "critical";
  if (reasons.some((reason) => reason.level === "elevated")) return "elevated";
  return "normal";
}

function toneFor(level: PressureLevel): "warn" | "crit" | undefined {
  return level === "critical" ? "crit" : level === "elevated" ? "warn" : undefined;
}

function Section({
  icon,
  title,
  note,
  children,
}: {
  icon: ReactNode;
  title: string;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="res-section">
      <header className="res-section-head">
        <span className="res-section-icon">{icon}</span>
        <span className="res-section-title">{title}</span>
        {note ? <span className="res-section-note">{note}</span> : null}
      </header>
      {children}
    </section>
  );
}

function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={`res-card${className ? ` ${className}` : ""}`}>{children}</div>;
}

export function ResourceDashboard() {
  const { t } = useI18n();
  const {
    snapshot,
    history,
    editors,
    state,
    error,
    lastSuccessAt,
    historyPid,
    historyMeta,
    serverPid,
    refreshing,
    refresh,
    range,
    setRange,
    paused,
    togglePaused,
  } = useResourceMonitor();

  const changeRange = useCallback((next: string) => {
    const match = RESOURCE_RANGES.find((entry) => entry.id === next);
    if (match) setRange(match.id);
  }, [setRange]);

  /**
   * The range control is the Sample button's width, **doubled**. A ratio of a content-sized button is
   * not computable in CSS — the button's width is its glyph, its gap, its label and its padding — so
   * the button is measured in the browser and published as the token the sheet multiplies
   * (`--res-header-button-width`; the sheet keeps a fallback for the first paint, before the measure).
   *
   * Only the resting label is published. While the button reads "Sampling…" it is narrower, and a
   * control that changed width on every click is the jitter this page must not add, so the measure is
   * ignored while a sample is in flight; the label returning to "Sample now" republishes the value it
   * had, which is the same number and changes no render.
   */
  const sampleButtonRef = useRef<HTMLButtonElement | null>(null);
  const refreshingRef = useRef(refreshing);
  const [buttonWidth, setButtonWidth] = useState<number | null>(null);

  useEffect(() => {
    refreshingRef.current = refreshing;
  }, [refreshing]);

  useEffect(() => {
    const node = sampleButtonRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const publish = () => {
      if (refreshingRef.current) return;
      const width = Math.round(node.getBoundingClientRect().width);
      if (width <= 0) return;
      setButtonWidth((previous) => (previous === width ? previous : width));
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const times = useMemo(() => history.map((point) => point.at), [history]);

  /**
   * What the window the reader chose actually contains. A range is a promise about the axis; the
   * samples are the truth, and the two differ whenever the process restarted, the page had been
   * closed, or the ring has not lived as long as the chart asks. The line says so in the section's
   * own footnote, so a six-hour chart never implies six hours of history that was never sampled.
   */
  const coverage = useMemo(() => {
    if (!historyMeta || history.length < 2) return null;
    const oldest = times[0] ?? historyMeta.oldestAt;
    const newest = times[times.length - 1] ?? historyMeta.oldestAt;
    if (oldest === null || newest === null) return null;
    const covered = Math.max(0, newest - oldest);
    if (covered >= historyMeta.windowMs * 0.9) {
      return t("resources.section.memory.coverage.full", {
        window: formatDuration(historyMeta.windowMs),
        resolution: formatDuration(historyMeta.resolutionMs),
      });
    }
    return t("resources.section.memory.coverage.partial", {
      from: formatTime(oldest),
      covered: formatDuration(covered),
      window: formatDuration(historyMeta.windowMs),
      resolution: formatDuration(historyMeta.resolutionMs),
    });
  }, [history.length, historyMeta, t, times]);

  const webSeries = useMemo<ChartSeries[]>(() => (snapshot ? [
    { id: "web-rss", label: "Next.js RSS", points: history.map((point) => point.web?.rss ?? null), color: SERIES_COLORS.webRss },
    { id: "web-heap", label: "Next.js heap used", points: history.map((point) => point.web?.heapUsed ?? null), color: SERIES_COLORS.webHeap },
    { id: "web-external", label: "Next.js external", points: history.map((point) => point.web?.external ?? null), color: SERIES_COLORS.webExternal },
  ] : []), [history, snapshot]);

  const runtimeSeries = useMemo<ChartSeries[]>(() => (snapshot ? [
    { id: "runtime-rss", label: "Pi runtime RSS", points: history.map((point) => point.runtime?.rss ?? null), color: SERIES_COLORS.runtimeRss },
    { id: "system-used", label: "Machine memory in use", points: history.map((point) => point.system?.used ?? null), color: SERIES_COLORS.systemUsed },
  ] : []), [history, snapshot]);

  const systemLevel = snapshot ? levelFor(snapshot, "system.") : "normal";
  const webLevel = snapshot ? levelFor(snapshot, "web.") : "normal";
  const runtimeLevel = snapshot ? levelFor(snapshot, "runtime.") : "normal";
  const sseLevel = snapshot ? levelFor(snapshot, "sse.") : "normal";

  // The age is a live duration, so it is asked of the hook that owns the one-second tick: a
  // `Date.now()` here would make the render impure, and the label would move on its own.
  const ageMs = useElapsedSince(lastSuccessAt);
  const freshness: { label: string; level: PressureLevel } = (() => {
    // A stopped page is not a broken page: the reading is the last one, and the reader stopped it.
    if (paused) return { label: t("resources.freshness.paused"), level: "normal" };
    if (state === "loading" && !snapshot) return { label: t("resources.freshness.loading"), level: "normal" };
    if (state === "error" || state === "stale") {
      return { label: t("resources.freshness.stale"), level: "critical" };
    }
    if (ageMs !== null && ageMs > RESOURCE_STALE_AFTER_MS) return { label: t("resources.freshness.stale"), level: "elevated" };
    return { label: t("resources.freshness.live"), level: "normal" };
  })();

  const runtimeMissing = snapshot?.runtime.at === null;

  return (
    <div className="res-view" role="region" aria-label={t("resources.title")}>
      {/* The page paints no title of its own: the top bar and the sidebar's row already name it, and a
          third copy of the same words is one too many. The region keeps its `aria-label`, so the page
          stays named. What is left in the header is the reader's pair of rows on the page's left edge
          (the window the chart is drawn over, and under it the two controls) and the reading's own
          stamp in the page's **upper-right corner**: the word the polling answers with — `reading`,
          `live`, `stale`, `paused` — beside the moment the last beat landed. The clock on the reader's
          machine cannot say any of that, because the question is the age of *these numbers*, not the
          time: a backgrounded tab stops polling, so this tab's figures can be twenty minutes old while
          another tab of the same page is live, and a monitor that stopped answering keeps its last good
          snapshot on screen as figures that look alive. The stamp is that difference. */}
      <header
        className="res-header"
        // The measured Sample button, published as the token the sheet doubles. Only a measured number
        // goes here; the static part of the rule is `.res-range-select` in `app/native-theme.css`.
        style={buttonWidth === null ? undefined : { "--res-header-button-width": `${buttonWidth}px` } as CSSProperties}
      >
        <div className="res-header-status">
          <div className="res-header-row res-header-row--state">
            <AppSelect
              aria-label={t("resources.range.aria")}
              className="res-range-select"
              value={range}
              onValueChange={changeRange}
              options={RESOURCE_RANGES.map((entry) => ({ value: entry.id, label: t(`resources.range.${entry.id}`) }))}
            />
          </div>
          <div className="res-header-row res-header-row--actions">
            {/* The click answers: the button wears the running state while the sample is being taken,
                so "Sample now" is visibly a hand on the meters between the page's own beats. */}
            <button
              type="button"
              ref={sampleButtonRef}
              className="res-button"
              onClick={refresh}
              disabled={refreshing}
              title={t("resources.refresh.tip")}
            >
              <ResourceGlyph name="refresh" className={refreshing ? "res-glyph--spin" : undefined} />
              <span>{t(refreshing ? "resources.refreshing" : "resources.refresh")}</span>
            </button>
            {/* The reader's switch over the polling, in Close's place: stopping the meters keeps the
                page and every figure on it, and the same switch starts the polling again. */}
            <button
              type="button"
              className="res-button res-button--stop"
              onClick={togglePaused}
              aria-pressed={paused}
              title={t(paused ? "resources.resume.tip" : "resources.stop.tip")}
            >
              <ResourceGlyph name={paused ? "play" : "pause"} />
              <span>{t(paused ? "resources.resume" : "resources.stop")}</span>
            </button>
          </div>
        </div>
        {/* The reading's stamp, in the header's upper-right corner: the state of the polling and the
            moment its last beat landed. `title` carries the reason a beat failed, in the app's own
            words. It is the header's second box, so the sheet anchors its right edge on the page. */}
        <span className={`res-chip res-chip--${freshness.level}`} title={error ? String(error) : undefined}>
          {freshness.label}
          {lastSuccessAt ? ` · ${formatTime(lastSuccessAt)}` : ""}
        </span>
      </header>

      {snapshot?.pressure.reasons.length ? (
        <div className={`res-pressure res-pressure--${snapshot.pressure.level}`} role="status">
          {/* The glyph sits on the level's 13px line, so it is that size: a 15px triangle fills its
              box and reads heavier than the word it marks. */}
          <ResourceGlyph name="alert" size={13} />
          <div className="res-pressure-body">
            <span className="res-pressure-level">
              {snapshot.pressure.level === "critical" ? t("resources.pressure.critical") : t("resources.pressure.elevated")}
            </span>
            <ul className="res-pressure-list">
              {snapshot.pressure.reasons.map((reason, index) => (
                <li key={`${reason.metric}-${index}`}>
                  <span className="res-pressure-reason">{reason.label}</span>
                  <span className="res-pressure-detail">{reason.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {!snapshot ? (
        <div className="res-empty">{state === "error" ? t("resources.loading.error") : t("resources.loading")}</div>
      ) : null}

      {snapshot ? (
        <>
          <div className="res-meta">
            <span>{t("resources.scope.web", { pid: formatCount(serverPid ?? snapshot.server.pid) })}</span>
            <span>{t("resources.scope.uptime", { value: formatDuration(snapshot.server.uptimeMs) })}</span>
            <span>{t("resources.scope.node", { value: snapshot.server.nodeVersion })}</span>
            <span>{t("resources.scope.history", { count: formatCount(history.length) })}</span>
            {historyPid !== null && historyPid !== snapshot.server.pid ? (
              <span className="res-meta-warn">{t("resources.scope.restarted")}</span>
            ) : null}
            {state === "stale" || state === "error" ? (
              // The stamp in the corner names the state in one word; this is the same news in a
              // sentence, and it carries the beat's reason as its tooltip too.
              <span className="res-meta-warn" title={error ? String(error) : undefined}>{t("resources.scope.stale")}</span>
            ) : null}
          </div>

          {/* The architecture: what is actually running — the OS processes, the
              sandbox boundary, the services inside them, and the accounting. */}
          {snapshot.processes ? (
            <Section icon={<ResourceGlyph name="layers" />} title={t("resources.section.architecture")}
              note={t("resources.section.architecture.note")}>
            <Card>
              <ResourceCardHead title={t("resources.card.architecture")} scope={t("resources.card.architecture.scope")} />
              <ResourceArchitecture section={snapshot.processes} />
            </Card>
            </Section>
          ) : null}

          {/* A. Overview */}
          <Section icon={<ResourceGlyph name="activity" />} title={t("resources.section.overview")}
            note={t("resources.section.overview.note")}>
            <div className="res-card-grid">
              <Card>
                <ResourceCardHead title={t("resources.card.system")} scope={snapshot.system.source} level={systemLevel} />
                <div className="res-card-metrics">
                  <ResourceMetric label={t("resources.metric.total")} metric={snapshot.system.total} />
                  <ResourceMetric label={t("resources.metric.used")} metric={snapshot.system.used} tone={toneFor(systemLevel)} />
                  <ResourceMetric label={t("resources.metric.available")} metric={snapshot.system.free} />
                  <ResourceMetric label={t("resources.metric.percent")} metric={snapshot.system.percentUsed} tone={toneFor(systemLevel)} />
                </div>
                <ResourceBar percent={snapshot.system.percentUsed.value} level={systemLevel} />
                {snapshot.system.used.state === "unavailable" ? (
                  <p className="res-card-note">{snapshot.system.used.note}</p>
                ) : null}
              </Card>

              <Card>
                <ResourceCardHead title={t("resources.card.web")} scope={`pid ${formatCount(snapshot.server.pid)}`} level={webLevel} />
                <div className="res-card-metrics">
                  <ResourceMetric label={t("resources.metric.rss")} metric={snapshot.web.rss} tone={toneFor(webLevel)} />
                  <ResourceMetric label={t("resources.metric.heapUsed")} metric={snapshot.web.heapUsed} />
                  <ResourceMetric label={t("resources.metric.heapTotal")} metric={snapshot.web.heapTotal} />
                  <ResourceMetric label={t("resources.metric.external")} metric={snapshot.web.external} />
                  <ResourceMetric label={t("resources.metric.arrayBuffers")} metric={snapshot.web.arrayBuffers} />
                  <ResourceMetric label={t("resources.metric.heapUtil")} metric={snapshot.web.heapUtilization} />
                </div>
                <ResourceBar percent={snapshot.web.heapUtilization.value} level={webLevel} />
                <p className="res-card-note">{t("resources.card.web.note")}</p>
              </Card>

              <Card className={runtimeMissing ? "res-card--missing-source" : ""}>
                <ResourceCardHead
                  title={t("resources.card.runtime")}
                  scope={snapshot.runtime.pid ? `pid ${formatCount(snapshot.runtime.pid)}` : snapshot.runtime.state}
                  level={runtimeLevel}
                />
                <div className="res-card-metrics">
                  <ResourceMetric label={t("resources.metric.rss")} metric={snapshot.runtime.process?.rss ?? null} tone={toneFor(runtimeLevel)} />
                  <ResourceMetric label={t("resources.metric.heapUsed")} metric={snapshot.runtime.process?.heapUsed ?? null} />
                  <ResourceMetric label={t("resources.metric.heapUtil")} metric={snapshot.runtime.process?.heapUtilization ?? null} />
                  <ResourceMetric label={t("resources.metric.sessions")} metric={snapshot.runtime.sessions?.loaded ?? null} />
                  <ResourceMetric label={t("resources.metric.running")} metric={snapshot.runtime.sessions?.running ?? null} />
                  <ResourceMetric label={t("resources.metric.tasks")} metric={snapshot.runtime.resources?.toolCalls ?? null} />
                </div>
                {runtimeMissing ? (
                  <p className="res-card-note">{snapshot.runtime.unavailableReason}</p>
                ) : (
                  <p className="res-card-note">{t("resources.card.runtime.note")}</p>
                )}
              </Card>

              <Card>
                <ResourceCardHead title={t("resources.card.active")} scope={t("resources.scope.page")} level={sseLevel} />
                <div className="res-card-metrics">
                  <ResourceMetric label={t("resources.metric.sse")} metric={snapshot.connections.sseConnections} tone={toneFor(sseLevel)} />
                  <ResourceMetric label={t("resources.metric.sseBytes")} metric={snapshot.connections.sseQueuedBytes} tone={toneFor(sseLevel)} />
                  <ResourceMetric label={t("resources.metric.watchers")} metric={snapshot.connections.fileWatchers} />
                  <ResourceMetric label={t("resources.metric.models")} metric={editors?.documents ?? null} />
                  <ResourceMetric label={t("resources.metric.diffEditors")} metric={editors?.diffEditors ?? null} />
                  <ResourceMetric label={t("resources.metric.terminals")} metric={snapshot.connections.terminals} />
                </div>
                <p className="res-card-note">{t("resources.card.active.note")}</p>
              </Card>
            </div>
          </Section>

          {/* B. Memory usage over time */}
          <Section icon={<ResourceGlyph name="server" />} title={t("resources.section.memory")}
            note={t("resources.section.memory.note", {
              samples: formatCount(history.length),
              interval: formatDuration(snapshot ? Math.max(1, history.length > 1 ? (times[times.length - 1] - times[0]) / (history.length - 1) : 0) : 0),
            })}>
            <div className="res-chart-grid">
              <ResourceChart
                title={t("resources.chart.web")}
                fromAt={times[0] ?? null}
                toAt={times[times.length - 1] ?? null}
                times={times}
                series={webSeries}
                markerAt={historyPid !== null && snapshot && historyPid !== snapshot.server.pid ? snapshot.server.startedAt : null}
                markerLabel={t("resources.chart.restart")}
                emptyLabel={t("resources.chart.empty")}
              />
              <ResourceChart
                title={t("resources.chart.runtime")}
                fromAt={times[0] ?? null}
                toAt={times[times.length - 1] ?? null}
                times={times}
                series={runtimeSeries}
                emptyLabel={t("resources.chart.empty.runtime")}
              />
            </div>
            <p className="res-section-foot">
              {t("resources.section.memory.foot")}
              {coverage ? <span className="res-section-foot-window">{coverage}</span> : null}
            </p>
          </Section>

          {/* C. Runtime and sessions */}
          <Section icon={<ResourceGlyph name="database" />} title={t("resources.section.runtime")}
            note={t("resources.section.runtime.note")}>
            <Card>
              {runtimeMissing ? (
                <ResourceUnavailable label={t("resources.card.runtime")} reason={snapshot.runtime.unavailableReason ?? ""} />
              ) : (
                <>
                  <div className="res-cols">
                    <div className="res-col">
                      <ResourceRow label={t("resources.metric.sessionsTotal")} value={formatCount(snapshot.runtime.sessions?.total?.value ?? null)} />
                      <ResourceRow label={t("resources.metric.sessionsLoaded")} value={formatCount(snapshot.runtime.sessions?.loaded?.value ?? null)} />
                      <ResourceRow label={t("resources.metric.running")} value={formatCount(snapshot.runtime.sessions?.running?.value ?? null)} />
                      <ResourceRow
                        label={t("resources.metric.idle")}
                        value={formatCount(snapshot.runtime.sessions?.idle?.value ?? null)}
                      />
                      <ResourceRow
                        label={t("resources.metric.viewOnly")}
                        value={formatCount(snapshot.runtime.sessions?.viewerOnly?.value ?? null)}
                        note={t("resources.metric.viewOnly.note")}
                      />
                      <ResourceRow
                        label={t("resources.metric.evictable")}
                        value={formatCount(snapshot.runtime.sessions?.evictable?.value ?? null)}
                      />
                    </div>
                    <div className="res-col">
                      <ResourceRow label={t("resources.metric.rss")} value={formatBytes(snapshot.runtime.process?.rss?.value ?? null)} note={t("resources.note.process")} />
                      <ResourceRow
                        label={t("resources.metric.loadedBytes")}
                        value={`≈ ${formatBytes(snapshot.runtime.sessions?.loadedBytes?.value ?? null)}`}
                        note={t("resources.metric.loadedBytes.note")}
                      />
                      <ResourceRow label={t("resources.metric.tasks")} value={formatCount(snapshot.runtime.resources?.toolCalls?.value ?? null)} note={t("resources.metric.tasks.note")} />
                      <ResourceRow label={t("resources.metric.subagents")} value={formatCount(snapshot.runtime.resources?.subagentRuns?.value ?? null)} />
                      <ResourceRow label={t("resources.metric.bgFeeds")} value={formatCount(snapshot.runtime.resources?.backgroundTaskFeeds?.value ?? null)} />
                      <ResourceRow label={t("resources.metric.mcp")} value={formatCount(snapshot.runtime.resources?.mcpProcesses?.value ?? null)} note={t("resources.metric.mcp.note")} />
                    </div>
                    <div className="res-col">
                      <ResourceRow
                        label={t("resources.metric.idleTimeout")}
                        value={formatDuration(snapshot.runtime.valve?.idleTimeoutMs ?? null)}
                      />
                      <ResourceRow label={t("resources.metric.idleCap")} value={formatBytes(snapshot.runtime.valve?.capBytes ?? null)} />
                      <ResourceRow
                        label={t("resources.metric.lastSweep")}
                        value={snapshot.runtime.valve?.lastSweepAt ? formatTime(snapshot.runtime.valve.lastSweepAt) : "—"}
                        note={t("resources.metric.lastSweep.note", { count: formatCount(snapshot.runtime.valve?.lastSweepReleased ?? 0) })}
                      />
                      <ResourceRow label={t("resources.metric.releasedTotal")} value={formatCount(snapshot.runtime.valve?.totalReleased ?? null)} />
                      <ResourceRow
                        label={t("resources.metric.heapPressure")}
                        value={snapshot.runtime.valve?.pressureEnabled
                          ? (snapshot.runtime.valve.pressureActive ? t("resources.pressure.active") : t("resources.pressure.armed"))
                          : t("resources.pressure.off")}
                        tone={snapshot.runtime.valve?.pressureActive ? "crit" : undefined}
                        note={t("resources.metric.heapPressure.note")}
                      />
                      <ResourceRow
                        label={t("resources.metric.sampleRing")}
                        value={formatCount(snapshot.runtime.sampleCount)}
                        note={t("resources.metric.sampleRing.note", { interval: formatDuration(snapshot.runtime.sampleIntervalMs) })}
                      />
                    </div>
                  </div>
                  {Object.keys(snapshot.runtime.sessions?.retainedBy ?? {}).length > 0 ? (
                    <div className="res-tags">
                      {Object.entries(snapshot.runtime.sessions?.retainedBy ?? {}).map(([reason, count]) => (
                        <span key={reason} className="res-tag" title={t("resources.retention.tip")}>
                          {reason} · {formatCount(count)}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {snapshot.runtime.retentionRows.length > 0 ? (
                    <div className="res-table">
                      <div className="res-table-head">
                        <span>{t("resources.table.session")}</span>
                        <span>{t("resources.table.state")}</span>
                        <span>{t("resources.table.bytes")}</span>
                        <span>{t("resources.table.reason")}</span>
                      </div>
                      {snapshot.runtime.retentionRows.map((row) => (
                        <div key={row.sessionLabel} className="res-table-row">
                          <span className="res-table-session">{row.sessionLabel}</span>
                          <span>{row.state}</span>
                          <span>{formatBytes(row.bytes)}</span>
                          <span className="res-table-reason">{row.retentionReason}</span>
                        </div>
                      ))}
                      {snapshot.runtime.retentionCovered > snapshot.runtime.retentionRows.length ? (
                        <div className="res-table-more">
                          {t("resources.table.more", {
                            shown: formatCount(snapshot.runtime.retentionRows.length),
                            total: formatCount(snapshot.runtime.retentionCovered),
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </Card>
          </Section>

          {/* D. Connections and buffers */}
          <Section icon={<ResourceGlyph name="radio" />} title={t("resources.section.connections")}
            note={t("resources.section.connections.note")}>
            <Card>
              <div className="res-cols">
                <div className="res-col">
                  <ResourceRow label={t("resources.metric.sse")} value={formatCount(snapshot.connections.sseConnections.value)} />
                  <ResourceRow label={t("resources.metric.agentStreams")} value={formatCount(snapshot.connections.agentEventStreams.value)} />
                  <ResourceRow
                    label={t("resources.metric.pageStreams")}
                    value={formatCount(snapshot.connections.pageStreams.value)}
                    note={Object.entries(snapshot.connections.pageStreams.kinds ?? {})
                      .map(([kind, count]) => `${kind} ${count}`)
                      .join(" · ") || undefined}
                  />
                  <ResourceRow label={t("resources.metric.watchers")} value={formatCount(snapshot.connections.fileWatchers.value)} />
                  <ResourceRow label={t("resources.metric.terminals")} value={formatCount(snapshot.connections.terminals.value)}
                    note={t("resources.metric.terminals.note", {
                      listeners: formatCount(snapshot.connections.terminals.listeners ?? 0),
                      detached: formatCount(snapshot.connections.terminals.detached ?? 0),
                    })} />
                </div>
                <div className="res-col">
                  <ResourceRow
                    label={t("resources.metric.sseBytes")}
                    value={formatBytes(snapshot.connections.sseQueuedBytes.value)}
                    tone={toneFor(sseLevel)}
                  />
                  <ResourceRow
                    label={t("resources.metric.nearThreshold")}
                    value={formatCount(snapshot.connections.streamsNearThreshold.value)}
                    tone={snapshot.connections.streamsNearThreshold.value ? "warn" : undefined}
                    note={t("resources.metric.nearThreshold.note", { high: formatBytes(snapshot.connections.sseHighWaterMarkBytes.value) })}
                  />
                  <ResourceRow
                    label={t("resources.metric.overBacklog")}
                    value={formatCount(snapshot.connections.streamsOverBacklogLimit.value)}
                    tone={snapshot.connections.streamsOverBacklogLimit.value ? "crit" : undefined}
                    note={t("resources.metric.overBacklog.note", { limit: formatBytes(snapshot.connections.sseBacklogLimitBytes.value) })}
                  />
                  <ResourceRow
                    label={t("resources.metric.dropping")}
                    value={formatCount(snapshot.connections.streamsDroppingFrames.value)}
                    tone={snapshot.connections.streamsDroppingFrames.value ? "warn" : undefined}
                  />
                  <ResourceRow label={t("resources.metric.droppedEvents")} value={formatCount(snapshot.connections.droppedEvents.value)} />
                  <ResourceRow
                    label={t("resources.metric.replay")}
                    value={`${formatCount(snapshot.runtime.replay?.events?.value ?? null)} · ${formatBytes(snapshot.runtime.replay?.bytes?.value ?? null)}`}
                    note={t("resources.metric.replay.note", { max: formatBytes(snapshot.runtime.replay?.maxBytes?.value ?? null) })}
                  />
                </div>
              </div>
              <p className="res-card-note">{t("resources.section.connections.note2")}</p>
            </Card>
          </Section>

          {/* E. Editors and file resources */}
          <Section icon={<ResourceGlyph name="code" />} title={t("resources.section.editors")}
            note={t("resources.section.editors.note")}>
            <Card>
              <div className="res-cols">
                <div className="res-col">
                  <ResourceRow label={t("resources.metric.models")} value={formatCount(editors?.documents.value ?? null)} />
                  <ResourceRow label={t("resources.metric.modelsActive")} value={formatCount(editors?.active.value ?? null)} />
                  <ResourceRow label={t("resources.metric.modelsInactive")} value={formatCount(editors?.inactive.value ?? null)}
                    note={editors?.inactive.note} />
                  <ResourceRow label={t("resources.metric.modelsParked")} value={formatCount(editors?.parked.value ?? null)} />
                  <ResourceRow
                    label={t("resources.metric.modelsClosed")}
                    value={formatCount(editors?.closed.value ?? null)}
                    tone={(editors?.closed.value ?? 0) > 0 ? "warn" : undefined}
                    note={editors?.closed.note}
                  />
                  <ResourceRow label={t("resources.metric.monacoModels")} value={formatCount(editors?.monacoModels.value ?? null)}
                    note={editors?.monacoModels.note} tone={editors && editors.monacoModels.value === null ? "missing" : undefined} />
                </div>
                <div className="res-col">
                  <ResourceRow label={t("resources.metric.parkedBytes")} value={formatBytes(editors?.parkedBytes.value ?? null)}
                    note={t("resources.metric.parkedBytes.note", { max: formatBytes(editors?.maxParkedBytes.value ?? null) })} />
                  <ResourceRow label={t("resources.metric.parkedProtected")} value={formatBytes(editors?.parkedProtectedBytes.value ?? null)}
                    note={editors?.parkedProtectedBytes.note} />
                  <ResourceRow label={t("resources.metric.releasedParked")} value={formatCount(editors?.releasedParked.value ?? null)} />
                  <ResourceRow label={t("resources.metric.diffEditors")} value={formatCount(editors?.diffEditors.value ?? null)}
                    note={t("resources.metric.diffEditors.note", {
                      created: formatCount(editors?.diffEditorsCreated.value ?? null),
                      disposed: formatCount(editors?.diffEditorsDisposed.value ?? null),
                    })} />
                  <ResourceRow label={t("resources.metric.watchers")} value={formatCount(snapshot.connections.fileWatchers.value)}
                    note={snapshot.connections.fileWatchers.note} />
                  <ResourceUnavailable label={t("resources.metric.watchedPaths")} reason={t("resources.metric.watchedPaths.reason")} />
                </div>
              </div>
              <p className="res-card-note">{t("resources.section.editors.note2")}</p>
            </Card>
          </Section>

          {/* F. Caches and memory management */}
          <Section icon={<ResourceGlyph name="layers" />} title={t("resources.section.caches")}
            note={snapshot.caches.prunersUnknown
              ? t("resources.section.caches.noteUnknown")
              : t("resources.section.caches.note", { count: formatCount(snapshot.caches.pruners.value) })}>
            <Card>
              <div className="res-table">
                <div className="res-table-head">
                  <span>{t("resources.table.store")}</span>
                  <span>{t("resources.table.count")}</span>
                  <span>{t("resources.table.bytes")}</span>
                  <span>{t("resources.table.state")}</span>
                </div>
                {snapshot.caches.caches.map((row) => (
                  <div key={row.name} className="res-table-row" title={row.note}>
                    <span className="res-table-session">{row.name}</span>
                    <span>{formatCount(row.count)}</span>
                    <span>{formatBytes(row.bytes.value)}</span>
                    <span className="res-table-reason">
                      {row.bytes.state === "measured" ? "measured" : row.bytes.state}
                      {row.prunable ? ` · ${t("resources.table.prunable")}` : ""}
                    </span>
                  </div>
                ))}
                {snapshot.caches.caches.length === 0 ? (
                  <div className="res-table-more">{t("resources.caches.empty")}</div>
                ) : null}
              </div>
              <div className="res-cols res-cols--tight">
                <div className="res-col">
                  <ResourceRow
                    label={t("resources.metric.cacheTotal")}
                    value={formatBytes(snapshot.caches.totalBytes.value)}
                    note={snapshot.caches.totalBytes.note}
                  />
                  <ResourceRow label={t("resources.metric.pruners")} value={formatCount(snapshot.caches.pruners.value)} />
                </div>
                <div className="res-col">
                  <ResourceRow
                    label={t("resources.metric.pressureRun")}
                    value={snapshot.caches.pressure ? formatTime(snapshot.caches.pressure.at) : "—"}
                    note={snapshot.caches.pressure
                      ? t("resources.metric.pressureRun.note", { reason: snapshot.caches.pressure.reason ?? "", freed: formatBytes(snapshot.caches.pressure.freedBytes) })
                      : t("resources.metric.pressureRun.never")}
                  />
                  <ResourceRow
                    label={t("resources.metric.budget")}
                    value={formatMegabytes(snapshot.web.budgetMb.value)}
                    tone={snapshot.web.overBudget ? "crit" : undefined}
                    note={t("resources.metric.budget.note")}
                  />
                </div>
              </div>
              {snapshot.caches.pressure?.actions.length ? (
                <div className="res-tags">
                  {snapshot.caches.pressure.actions.map((action, index) => (
                    <span key={`${action.name}-${index}`} className="res-tag">
                      {action.name} · −{formatBytes(action.bytesFreed)}
                    </span>
                  ))}
                </div>
              ) : null}
              <p className="res-card-note">{t("resources.section.caches.note2")}</p>
            </Card>
          </Section>
        </>
      ) : null}
    </div>
  );
}
