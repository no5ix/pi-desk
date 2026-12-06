"use client";

/**
 * The dashboard's cards, rows and badges.
 *
 * One rule runs through every number here: a figure carries the state it was read with.
 * `measured` is printed as a number, `estimate`/`partial` as a number with the mark that says the
 * app is naming bytes it can count, not bytes the OS has taken back, and `unavailable` as an
 * em-dash with the reason in its title. There is no code path in this file that prints a `0` for a
 * metric the app does not collect.
 */

import { memo, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { Metric, MetricState, PressureLevel } from "@/lib/resource-monitor/protocol.ts";
import { formatBytes, formatCount, formatDuration, formatPercent, formatTime, UNAVAILABLE_MARK } from "./resource-format.ts";

const STATE_MARK: Record<Exclude<MetricState, "measured">, string> = {
  estimate: "≈",
  partial: "≥",
  unavailable: UNAVAILABLE_MARK,
};

export function formatMetric(metric: Metric | null | undefined): string {
  if (!metric || metric.value === null) return UNAVAILABLE_MARK;
  if (metric.state === "unavailable") return UNAVAILABLE_MARK;
  const value = metric.unit === "bytes"
    ? formatBytes(metric.value)
    : metric.unit === "percent"
      ? formatPercent(metric.value)
      : metric.unit === "ms"
        ? formatDuration(metric.value)
        : formatCount(metric.value);
  return metric.state === "estimate" || metric.state === "partial" ? `${STATE_MARK[metric.state]} ${value}` : value;
}

/**
 * One labelled number.
 *
 * `warn`/`crit` are decided by the caller from the monitor's classification — a card never
 * compares a value to a threshold it invented, because a threshold in a component is a threshold
 * the monitoring layer does not know about.
 */
export const ResourceMetric = memo(function ResourceMetric({
  label,
  metric,
  hint,
  tone,
}: {
  label: string;
  metric: Metric | null | undefined;
  /** The source line the card prints under the number, when the metric has no note of its own. */
  hint?: string;
  tone?: "warn" | "crit";
}) {
  const missing = !metric || metric.value === null || metric.state === "unavailable";
  const { t } = useI18n();
  const note = metric?.note ?? hint ?? metric?.source ?? "";
  const title = [
    metric ? `source: ${metric.source}` : "",
    note,
    metric?.at ? `read ${formatTime(metric.at)}` : "",
  ].filter(Boolean).join(" · ");
  return (
    <div
      className={`res-metric${tone ? ` res-metric--${tone}` : ""}${missing ? " res-metric--missing" : ""}`}
      title={title}
    >
      <span className="res-metric-label">{label}</span>
      <span className="res-metric-value">{formatMetric(metric)}</span>
      {metric && metric.state !== "measured" && metric.state !== "unavailable" ? (
        <span className="res-metric-state">{t(`resources.state.${metric.state}`)}</span>
      ) : null}
    </div>
  );
});

/** A card's head: a title, the process it belongs to, and the state chip. */
export function ResourceCardHead({
  title,
  scope,
  level,
  extra,
}: {
  title: string;
  scope: string;
  level?: PressureLevel;
  extra?: ReactNode;
}) {
  return (
    <div className="res-card-head">
      <span className="res-card-title">{title}</span>
      <span className="res-card-scope">{scope}</span>
      {level && level !== "normal" ? (
        <span className={`res-chip res-chip--${level}`}>
          {level === "elevated" ? "elevated" : "critical"}
        </span>
      ) : null}
      {extra}
    </div>
  );
}

/** A row in a table-like section: label, figure, and the provenance the figure needs. */
export const ResourceRow = memo(function ResourceRow({
  label,
  value,
  note,
  tone,
}: {
  label: string;
  value: ReactNode;
  note?: string;
  tone?: "warn" | "crit" | "missing";
}) {
  return (
    <div className={`res-row${tone ? ` res-row--${tone}` : ""}`}>
      <span className="res-row-label">{label}</span>
      <span className="res-row-value">{value}</span>
      {note ? <span className="res-row-note">{note}</span> : null}
    </div>
  );
});

/**
 * A metric that is not collected, said as a fact with the reason — the shape the dashboard uses
 * whenever a card would otherwise be a zero. The figure is the same mark `formatMetric` gives an
 * unavailable metric: a metric the app does not read is never a `0` and never a localised word that
 * a formatter would disagree with.
 */
export function ResourceUnavailable({ label, reason }: { label: string; reason: string }) {
  return (
    <div className="res-row res-row--missing" title={reason}>
      <span className="res-row-label">{label}</span>
      <span className="res-row-value">{UNAVAILABLE_MARK}</span>
      <span className="res-row-note">{reason}</span>
    </div>
  );
}

/** The bar a card draws under a percentage that exists. No bar at all when the figure is missing. */
export function ResourceBar({ percent, level }: { percent: number | null; level?: PressureLevel }) {
  if (percent === null || !Number.isFinite(percent)) {
    return <div className="res-bar res-bar--missing" aria-hidden="true" />;
  }
  const width = Math.min(100, Math.max(0, Math.round(percent)));
  return (
    <div className={`res-bar${level && level !== "normal" ? ` res-bar--${level}` : ""}`} aria-hidden="true">
      <span className="res-bar-fill" style={{ width: `${width}%` }} />
    </div>
  );
}
