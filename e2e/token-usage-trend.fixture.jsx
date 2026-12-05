import { createRoot } from "react-dom/client";
import { useMemo, useState } from "react";
import { I18nProvider, useI18n } from "@/hooks/useI18n";
import { TokenUsageChart } from "@/components/tasks/TokenUsageChart";
import { chartDaysFor } from "@/components/tasks/usage-chart-helpers";
import { startOfDay, stepAnchor, visibleDays } from "@/components/tasks/calendar-helpers";
import { payloadFor, dayKey, weekOf } from "./token-usage-trend.data.mjs";

/**
 * The Tasks page token chart, measured in a browser.
 *
 * The chart's promise is that it is the calendar's period, drawn as bars, and
 * the fixture is therefore the calendar's own toolbar wired to the chart's own
 * inputs: one `view` and one `anchor`, exactly as `components/tasks/TaskCalendar.tsx`
 * holds them, and no date state of the chart's own. `/api/usage/daily` is
 * answered from `token-usage-trend.data.mjs`, so the driver can predict the
 * bars, the summary, the quiet days and the future days before it looks.
 *
 * What `e2e/token-usage-trend.mjs` then measures:
 * - Week view: seven bars, Month view: one per day of the month (28/29/30/31);
 * - the arrows, Today and the Week/Month switch move the bars with the grid;
 * - a period's summary is its days added up, and rapid navigation ends on the
 *   period on screen, not on whichever reply arrived last;
 * - a quiet day is a zero-height bar and the sequence keeps its date;
 * - the hover tooltip names the whole date and the day's three numbers, and the
 *   edge columns' tooltips stay inside the card;
 * - a dense month at a phone width labels days without overlapping them;
 * - light and dark themes both paint two distinguishable segments.
 */

const query = new URLSearchParams(window.location.search);

function parseAnchor() {
  const raw = query.get("anchor");
  if (!raw) return startOfDay(new Date());
  const [y, m, d] = raw.split("-").map(Number);
  return new Date(y, m - 1, d);
}

// The route, answered from the shared fixture data: every day in the asked
// range, zeros included, exactly the shape the real route answers.
//
// `?latency=<ms>` makes periods *older than this week* slow to answer, which is
// how the stale-reply rule gets measured: a period the reader has left can only
// overtake the one on screen if the one on screen is quick.
const realFetch = globalThis.fetch.bind(globalThis);
const SLOW_AFTER = Number(query.get("latency") ?? "0");
const CURRENT_WEEK_START = weekOf(new Date())[0].getTime();
globalThis.fetch = (input, init) => {
  const raw = String(input);
  const url = new URL(raw, window.location.href);
  if (!url.pathname.endsWith("/api/usage/daily")) return realFetch(raw, init);
  const from = Number(url.searchParams.get("from"));
  const to = Number(url.searchParams.get("to"));
  const body = JSON.stringify(payloadFor(from, to));
  // What the driver's measurement is being served, for a failure to read itself.
  window.__lastUsage = { search: url.search, days: payloadFor(from, to).days.slice(0, 3) };
  const respond = () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
  const slow = SLOW_AFTER > 0 && from < CURRENT_WEEK_START;
  if (!slow) return Promise.resolve(respond());
  return new Promise((resolve) => setTimeout(() => resolve(respond()), SLOW_AFTER));
};

function Harness() {
  const { t, locale } = useI18n();
  const [view, setView] = useState(query.get("view") === "week" ? "week" : "month");
  const [anchor, setAnchor] = useState(parseAnchor);

  const days = useMemo(() => visibleDays(view, anchor), [view, anchor]);
  const chartDays = useMemo(() => chartDaysFor(view, anchor, days), [view, anchor, days]);
  const title = useMemo(() => {
    if (view === "month") return new Intl.DateTimeFormat(locale, { year: "numeric", month: "long" }).format(anchor);
    const format = new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" });
    const first = days[0];
    const last = days[days.length - 1];
    return `${format.format(first)} – ${format.format(last)}`;
  }, [view, anchor, days, locale]);

  return (
    <div className="scheduled-view tasks-view tasks-view--calendar" style={{ height: "100dvh" }}>
      <div className="task-cal">
        <div className="task-cal-bar">
          <h2 className="task-cal-range" data-test="range">{title}</h2>
          <div className="task-cal-bar-end">
            <div className="task-seg is-small" role="group" aria-label="Range">
              <button type="button" data-test="week" aria-pressed={view === "week"} onClick={() => setView("week")}>{t("tasks.calendar.week")}</button>
              <button type="button" data-test="month" aria-pressed={view === "month"} onClick={() => setView("month")}>{t("tasks.calendar.month")}</button>
            </div>
            <button type="button" className="task-cal-today" data-test="today" onClick={() => setAnchor(startOfDay(new Date()))}>{t("tasks.calendar.today")}</button>
            <button type="button" className="task-cal-icon-btn" data-test="prev" aria-label="Previous" onClick={() => setAnchor((current) => stepAnchor(view, current, -1))}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>
            </button>
            <button type="button" className="task-cal-icon-btn" data-test="next" aria-label="Next" onClick={() => setAnchor((current) => stepAnchor(view, current, 1))}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
            </button>
          </div>
        </div>
        <TokenUsageChart
          view={view}
          days={chartDays}
          label={title}
          refreshKey="fixture"
        />
        <div className="task-cal-body">
          <div className="task-cal-main" data-test="grid">
            <div className="task-cal-week">
              {days.slice(0, 7).map((day) => (
                <div key={dayKey(day)} className="task-cal-week-col">
                  <div className="task-cal-week-head"><span>{dayKey(day)}</span></div>
                  <div className="task-cal-week-list"><span className="task-cal-empty">grid</span></div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(
  <I18nProvider>
    <Harness />
  </I18nProvider>,
);
