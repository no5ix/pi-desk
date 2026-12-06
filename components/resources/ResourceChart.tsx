"use client";

/**
 * The dashboard's chart: an SVG polyline, and nothing else.
 *
 * The app ships no chart library (`package.json` has none, and the Artifacts page's metric bars are
 * hand-drawn boxes in `app/native-theme.css`), so a dashboard that pulled one in would be a
 * dependency for one page. This is the same shape as the rest of the app's read-only views: the
 * markup *is* the data — no instance to dispose, no resize observer to unhook, no canvas buffer to
 * leak when the page is closed. That is what "the Resource page must not accumulate charts" means
 * in practice: switching between Resource and Artifacts ten times creates nothing but DOM the
 * browser already owns.
 *
 * A **gap is drawn, not smoothed**. A series with holes — the runtime not answering, the page
 * closed, the server restarted — must show them, because a line drawn across a hole claims the
 * metric kept growing through it.
 *
 * The plot stretches with the column (`preserveAspectRatio="none"`), and a stretched SVG distorts
 * its text — so every label lives in HTML over the plot, positioned by percentage of the same box.
 * The lines carry `vector-effect="non-scaling-stroke"` so a stretch never thickens them.
 */

import { memo, useMemo, useRef, useState } from "react";
import { axisUnit, formatBytes, formatTime } from "./resource-format.ts";

export interface ChartSeries {
  id: string;
  label: string;
  /** Bytes, or null where that sample had no value. A null starts a gap. */
  points: (number | null)[];
  /** The series' colour: a CSS custom property name, so the theme owns the ink. */
  color: string;
}

export interface ResourceChartProps {
  title: string;
  fromAt: number | null;
  toAt: number | null;
  times: number[];
  series: ChartSeries[];
  /** A vertical line by timestamp: a server restart is a place on the axis, not a slope. */
  markerAt?: number | null;
  markerLabel?: string;
  emptyLabel?: string;
}

const WIDTH = 1000;
const HEIGHT = 150;
const PAD_TOP = 8;
const PAD_BOTTOM = 10;
const PAD_LEFT = 2;
const PAD_RIGHT = 2;

interface Geometry {
  first: number;
  last: number;
  top: number;
  unit: { divisor: number; label: "B" | "KB" | "MB" | "GB" };
  ticks: { value: number; topPct: number }[];
  lines: (ChartSeries & { d: string })[];
  xPct: (at: number) => number;
}

function geometry(times: number[], series: ChartSeries[]): Geometry {
  const values = series.flatMap((entry) => entry.points).filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  const max = values.length > 0 ? Math.max(...values) : 0;
  const unit = axisUnit(max || 1);
  // A round axis top in the chosen unit, so the four labels read against the cards' figures.
  const top = max > 0 ? (Math.ceil((max / 3) * 1.0001) * 3) : unit.divisor * 3;
  const first = times[0] ?? 0;
  const last = times[times.length - 1] ?? first;
  const span = Math.max(1, last - first);
  const xPct = (at: number) => ((at - first) / span) * 100;
  const yAt = (bytes: number) => HEIGHT - PAD_BOTTOM - (bytes / top) * (HEIGHT - PAD_TOP - PAD_BOTTOM);
  const paths: (ChartSeries & { d: string })[] = series.map((entry) => {
    let d = "";
    let open = false;
    for (let i = 0; i < times.length; i += 1) {
      const value = entry.points[i];
      if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
        open = false;
        continue;
      }
      const x = (PAD_LEFT + xPct(times[i]) / 100 * (WIDTH - PAD_LEFT - PAD_RIGHT)).toFixed(1);
      const y = yAt(value).toFixed(1);
      d += open ? ` L${x} ${y}` : ` M${x} ${y}`;
      open = true;
    }
    return { id: entry.id, label: entry.label, points: entry.points, color: entry.color, d: d.trim() };
  });
  return {
    first,
    last,
    top,
    unit,
    ticks: [top, (top * 2) / 3, top / 3, 0].map((value) => ({
      value,
      topPct: ((PAD_TOP + (1 - value / top) * (HEIGHT - PAD_TOP - PAD_BOTTOM)) / HEIGHT) * 100,
    })),
    lines: paths,
    xPct,
  };
}

export const ResourceChart = memo(function ResourceChart({
  title,
  fromAt,
  toAt,
  times,
  series,
  markerAt,
  markerLabel,
  emptyLabel = "No samples yet",
}: ResourceChartProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const geo = useMemo(() => geometry(times, series), [times, series]);
  const hasData = series.some((entry) => entry.points.some((value) => typeof value === "number" && Number.isFinite(value) && value >= 0));

  const onMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const host = hostRef.current;
    if (!host || times.length === 0) return;
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const at = geo.first + (ratio * (geo.last - geo.first));
    // The nearest real sample: the readout quotes a measurement, never an interpolation.
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < times.length; i += 1) {
      const distance = Math.abs(times[i] - at);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    setHoverIndex(best);
  };

  const markerPct = markerAt !== null && markerAt !== undefined && times.length > 1
    ? geo.xPct(times.reduce((best, at, index) => (Math.abs(at - markerAt) < Math.abs(times[best] - markerAt) ? index : best), 0))
    : null;

  return (
    <div className="res-chart">
      <div className="res-chart-head">
        <span className="res-chart-title">{title}</span>
        <span className="res-chart-window">{fromAt && toAt ? `${formatTime(fromAt)} → ${formatTime(toAt)}` : ""}</span>
      </div>
      {hasData ? (
        <div
          className="res-chart-plot"
          ref={hostRef}
          onPointerMove={onMove}
          onPointerLeave={() => setHoverIndex(null)}
        >
          {geo.ticks.map((tick) => (
            <span key={tick.value} className="res-chart-tick" style={{ top: `${tick.topPct}%` }}>
              {tick.value === 0 ? "0" : `${Math.round(tick.value / geo.unit.divisor)}${geo.unit.label}`}
            </span>
          ))}
          <svg className="res-chart-svg" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={title}>
            {geo.ticks.map((tick) => {
              const y = (tick.topPct / 100) * HEIGHT;
              return <line key={tick.value} className="res-chart-grid" x1={0} x2={WIDTH} y1={y} y2={y} vectorEffect="non-scaling-stroke" />;
            })}
            {markerPct !== null ? (
              <line
                className="res-chart-marker"
                x1={(markerPct / 100) * WIDTH}
                x2={(markerPct / 100) * WIDTH}
                y1={0}
                y2={HEIGHT}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
            {geo.lines.map((line) => (
              <path key={line.id} className="res-chart-line" style={{ stroke: line.color }} d={line.d} vectorEffect="non-scaling-stroke" />
            ))}
            {hoverIndex !== null ? (
              <line
                className="res-chart-cursor"
                x1={(geo.xPct(times[hoverIndex]) / 100) * WIDTH}
                x2={(geo.xPct(times[hoverIndex]) / 100) * WIDTH}
                y1={0}
                y2={HEIGHT}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </svg>
          {hoverIndex !== null ? (
            <div className="res-chart-readout" style={{ left: `${Math.min(72, Math.max(0, geo.xPct(times[hoverIndex]) - 12))}%` }}>
              <span className="res-chart-readout-time">{formatTime(times[hoverIndex])}</span>
              {series.map((entry) => (
                <span key={entry.id} className="res-readout-row">
                  <span className="res-legend-swatch" style={{ background: entry.color }} />
                  {entry.label}
                  <b>{formatBytes(entry.points[hoverIndex] ?? null)}</b>
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="res-chart-empty">{emptyLabel}</div>
      )}
      <div className="res-chart-foot">
        <div className="res-chart-legend">
          {series.map((entry) => (
            <span key={entry.id} className="res-legend-row">
              <span className="res-legend-swatch" style={{ background: entry.color }} />
              {entry.label}
            </span>
          ))}
        </div>
        {markerLabel && markerPct !== null ? <span className="res-chart-marker-note">{markerLabel}</span> : null}
      </div>
    </div>
  );
});
