"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { CalendarView } from "./calendar-helpers";
import { startOfDay } from "./calendar-helpers";
import {
  buildUsageBars,
  chartRange,
  DAY_NUMBER_LABEL_PX,
  formatCompactTokens,
  formatTokenCount,
  labelStride,
  MIN_LABEL_WIDTH_PX,
  showLabel,
  summarizeUsage,
  tooltipEdge,
} from "./usage-chart-helpers";
import { useDailyUsage } from "./useDailyUsage";

interface Props {
  /** The calendar's own view. The chart has no view of its own. */
  view: CalendarView;
  /** The calendar's visible days, passed in so the chart keeps no date state. */
  days: Date[];
  /** The period's label, for the card's title and for screen readers. */
  label: string;
  /** A calendar reload re-reads the chart with it. */
  refreshKey: string;
}

const REFRESH_MS = 60_000;

/**
 * Daily token usage above the Tasks calendar.
 *
 * The bars are the period the calendar is already showing: Week draws the seven
 * visible days, Month draws the month's own days, and the arrows, Today and the
 * Week/Month switch move this chart because it is handed the same `view` and the
 * same days. It holds no date state of its own — that is the feature, and the
 * reason a bar cannot disagree with the column beside it.
 *
 * A bar is stacked input under output, scaled to the period's busiest day, so a
 * week and a 31-day month read the same way. A quiet day is a zero-height bar
 * that keeps its label: a gap in the sequence would read as a missing date,
 * which is a different claim. A day after today draws nothing, because a clock
 * ahead of the data can otherwise be shown as a measured zero.
 */
export function TokenUsageChart({ view, days, label, refreshKey }: Props) {
  const { t, locale } = useI18n();
  const range = useMemo(() => chartRange(days), [days]);
  const { data, stale, failed, refreshing, refresh } = useDailyUsage(range, refreshKey);

  // "Today" is a boundary the render must not compute: it is read in an effect and
  // re-read on the beat that refreshes the numbers, so a page left open across
  // midnight moves a day out of the future without a render that is not pure.
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  const plotRef = useRef<HTMLDivElement | null>(null);
  const [plotWidth, setPlotWidth] = useState(0);
  const [hovered, setHovered] = useState<number | null>(null);

  // The label thinning is a measurement, not a guess: the plot's own width,
  // re-read when the panel resizes. A week's labels are weekday names and a
  // month's are day numbers, and the stride that keeps them apart is a function
  // of which of the two is being printed.
  useEffect(() => {
    const node = plotRef.current;
    if (!node) return;
    const measure = () => setPlotWidth(node.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // A task finishing is the news this chart cares about, so the open period is
  // re-read while the page is open — on a focus, on a tab becoming visible, and
  // on a slow beat — never while the reader is typing into the composer.
  useEffect(() => {
    const visible = () => document.visibilityState === "visible";
    const onFocus = () => {
      if (visible()) refresh();
    };
    const onVisible = () => {
      if (visible()) refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    const timer = setInterval(onVisible, REFRESH_MS);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(timer);
    };
  }, [refresh]);

  const bars = useMemo(() => buildUsageBars(days, data, now), [days, data, now]);
  const summary = useMemo(() => summarizeUsage(bars), [bars]);
  const stride = labelStride(days.length, plotWidth, view === "week" ? MIN_LABEL_WIDTH_PX : DAY_NUMBER_LABEL_PX);
  const labelFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, view === "week" ? { weekday: "short" } : { day: "numeric" }),
    [locale, view],
  );
  const dateFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, { weekday: "short", year: "numeric", month: "short", day: "numeric" }),
    [locale],
  );
  const busy = refreshing && !data;
  const shown = data ?? (refreshing ? stale : null);
  const empty = Boolean(shown) && summary.total === 0;

  const onLeave = useCallback(() => setHovered(null), []);
  const onMove = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    const rect = node.getBoundingClientRect();
    if (!rect.width || !bars.length) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    const index = Math.min(bars.length - 1, Math.max(0, Math.floor(ratio * bars.length)));
    setHovered(index);
  }, [bars.length]);

  return (
    <section className="task-usage" aria-label={t("tasks.usage.title")} aria-busy={busy}>
      <header className="task-usage-head">
        <h3 className="task-usage-heading">{t("tasks.usage.title")}</h3>
        <p className="task-usage-period">{label}</p>
        <div className="task-usage-legend" aria-hidden="true">
          <span className="task-usage-legend-item">
            <span className="task-usage-swatch task-usage-swatch--input" />
            {t("tasks.usage.input")}
          </span>
          <span className="task-usage-legend-item">
            <span className="task-usage-swatch task-usage-swatch--output" />
            {t("tasks.usage.output")}
          </span>
        </div>
      </header>

      <dl className="task-usage-totals">
        <div className="task-usage-total">
          <dt>{t("tasks.usage.input")}</dt>
          <dd>{formatCompactTokens(summary.input, locale)}</dd>
        </div>
        <div className="task-usage-total">
          <dt>{t("tasks.usage.output")}</dt>
          <dd>{formatCompactTokens(summary.output, locale)}</dd>
        </div>
        <div className="task-usage-total is-total">
          <dt>{t("tasks.usage.total")}</dt>
          <dd>{formatCompactTokens(summary.total, locale)}</dd>
        </div>
      </dl>

      {failed ? <p className="task-usage-state is-error">{t("tasks.usage.loadFailed")}</p> : null}
      {!failed && empty ? <p className="task-usage-state">{t("tasks.usage.empty")}</p> : null}

      <div className="task-usage-plot" ref={plotRef}>
        <div
          className={`task-usage-bars${busy ? " is-loading" : ""}${refreshing && data ? " is-refreshing" : ""}`}
          style={{ "--task-usage-columns": String(days.length) } as React.CSSProperties}
          onMouseMove={onMove}
          onMouseLeave={onLeave}
        >
          {bars.map((bar, index) => {
            const day = new Date(bar.at);
            const height = summary.max > 0 ? Math.min(100, (bar.total / summary.max) * 100) : 0;
            // Each segment carries its own share of the day's bar, as a percentage
            // of the bar's own height: a stack sized by one engine's flex reading is
            // another engine's invisible input.
            const inputShare = bar.total > 0 ? 100 - (bar.output / bar.total) * 100 : 0;
            const outputShare = bar.total > 0 ? (bar.output / bar.total) * 100 : 0;
            // A day with some usage but an almost-empty bar (a quiet day beside a
            // heavy one, in a 155M month) gets the thin floor, so both of its
            // segments stay visible instead of one eating the few pixels there are.
            const isThin = bar.total > 0 && height < 6;
            const edge = tooltipEdge(index, bars.length);
            const labelled = showLabel(index, bars.length, stride);
            return (
              <div
                key={bar.key}
                className={`task-usage-col${bar.future ? " is-future" : ""}${isToday(bar.at) ? " is-today" : ""}`}
                onPointerEnter={() => setHovered(index)}
                onPointerLeave={onLeave}
              >
                <div className="task-usage-barbox">
                  <div
                    className={`task-usage-bar${bar.total === 0 ? " is-empty" : ""}${isThin ? " is-thin" : ""}`}
                    style={{ height: `${height}%` } as React.CSSProperties}
                    aria-label={barLabel(bar, locale)}
                  >
                    <span className="task-usage-seg task-usage-seg--output" style={{ height: `${outputShare}%` } as React.CSSProperties} />
                    <span className="task-usage-seg task-usage-seg--input" style={{ height: `${inputShare}%` } as React.CSSProperties} />
                  </div>
                  {hovered === index ? (
                    <span className={`task-usage-tip is-${edge}`}>
                      <span className="task-usage-tip-date">{dateFormat.format(day)}</span>
                      {bar.future ? (
                        <span className="task-usage-tip-row">{t("tasks.usage.futureDay")}</span>
                      ) : (
                        <>
                          <span className="task-usage-tip-row">
                            <span className="task-usage-tip-key">{t("tasks.usage.input")}</span>
                            <span className="task-usage-tip-value">{formatTokenCount(bar.input, locale)}</span>
                          </span>
                          <span className="task-usage-tip-row">
                            <span className="task-usage-tip-key">{t("tasks.usage.output")}</span>
                            <span className="task-usage-tip-value">{formatTokenCount(bar.output, locale)}</span>
                          </span>
                          <span className="task-usage-tip-row is-total">
                            <span className="task-usage-tip-key">{t("tasks.usage.total")}</span>
                            <span className="task-usage-tip-value">{formatTokenCount(bar.total, locale)}</span>
                          </span>
                        </>
                      )}
                    </span>
                  ) : null}
                </div>
                <span className="task-usage-label">
                  {labelled ? <span className="task-usage-label-text">{labelFormat.format(day)}</span> : null}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

/** A bar's accessible name: the date and the two numbers it draws. */
function barLabel(bar: { at: number; input: number; output: number }, locale: string): string {
  const date = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(new Date(bar.at));
  const plural = (value: number, word: string) => `${formatTokenCount(value, locale)} ${value === 1 ? word : `${word}s`}`;
  return `${date}: ${plural(bar.input, "input token")}, ${plural(bar.output, "output token")}`;
}

function isToday(at: number): boolean {
  return at === startOfDay(new Date()).getTime();
}
