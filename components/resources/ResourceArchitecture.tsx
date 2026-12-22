"use client";

/**
 * The Resource dashboard's architecture section.
 *
 * This is the page's answer to "what is actually running": a diagram of the
 * process tree this application forms (browser → web server → gateway chain →
 * Pi runtime → trusted child launcher → per-session executors → their children),
 * the live tree with real pids and counters, the executor lifecycle, and the
 * isolation model — all of it rendered from `snapshot.processes`, which the
 * server builds from the runtime's bounded report, the launcher's status, the
 * executors' own counters, and one `ps` read of this process's ancestry.
 *
 * The visual contract, kept deliberate:
 *
 *  - **OS processes are solid boxes with pids. Logical services are dashed
 *    chips with no pid.** The Git broker, the scheduler, the MCP host, the
 *    session registry: chips inside the process that hosts them. Nothing in
 *    this component draws a service as a process, and no service has a PID.
 *  - **The sandbox is a boundary, not a box**: a dashed zone that *contains*
 *    the processes Seatbelt confines, labelled with what enforces it. On
 *    platforms without Seatbelt the zone renders as "no OS sandbox here" and
 *    the launcher row as the unavailable state — a claim the platform cannot
 *    support is the one picture this section must never paint.
 *  - **A missing figure is an em-dash with its reason**, never a zero, and a
 *    CPU percent says on hover whether it is a self-measured delta or a `ps`
 *    lifetime average.
 *  - The section owns **no timer**: it renders from the snapshot the page's
 *    single polling hook delivers, and its only state is which rows the reader
 *    expanded — local, bounded, and gone when the page closes.
 */

import { useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { ProcessNode, ProcessService, ProcessTreeSection } from "@/lib/resource-monitor/protocol.ts";
import { ResourceGlyph } from "./ResourceGlyph.tsx";
import { formatMetric } from "./ResourceCards.tsx";
import { formatCount, formatDuration, formatTime, UNAVAILABLE_MARK } from "./resource-format.ts";

function pidText(pid: number | null): string {
  return pid === null ? UNAVAILABLE_MARK : `${pid}`;
}

/** The tree view: flat nodes + ppid links, expanded by the reader's own clicks. */
interface TreeRow {
  node: ProcessNode;
  depth: number;
  parentKey: string | null;
  hasChildren: boolean;
}

function buildTree(section: ProcessTreeSection): TreeRow[] {
  const nodes = section.nodes;
  const pidSet = new Set(nodes.map((node) => node.pid).filter((pid): pid is number => typeof pid === "number"));
  const childrenOf = new Map<number, ProcessNode[]>();
  for (const node of nodes) {
    if (node.ppid === null || !pidSet.has(node.ppid) || node.ppid === node.pid) continue;
    const list = childrenOf.get(node.ppid) ?? [];
    list.push(node);
    childrenOf.set(node.ppid, list);
  }
  const keyByPid = new Map(nodes.map((node) => [node.pid, node.key]));
  const rows: TreeRow[] = [];
  const visit = (node: ProcessNode, depth: number) => {
    const kids = node.pid === null ? [] : childrenOf.get(node.pid) ?? [];
    rows.push({ node, depth, parentKey: node.pid === null ? null : (keyByPid.get(node.ppid ?? -1) ?? null), hasChildren: kids.length > 0 });
    for (const child of kids) visit(child, depth + 1);
  };
  for (const node of nodes) {
    const isRoot = node.ppid === null || !pidSet.has(node.ppid) || node.ppid === node.pid;
    if (isRoot) visit(node, 0);
  }
  return rows;
}

/**
 * Which rows the reader can see: a row is on screen when every ancestor above
 * it is expanded. The expander's state is the reader's own, and a collapsed
 * group takes **no** layout space — the tree never shows a child whose parent
 * the reader closed.
 */
function visibleRows(rows: TreeRow[], expanded: Set<string>): TreeRow[] {
  const out: TreeRow[] = [];
  const ancestorKeys: string[] = [];
  for (const row of rows) {
    const visible = row.depth === 0
      || (ancestorKeys[row.depth - 1] === row.parentKey && expanded.has(row.parentKey!));
    ancestorKeys[row.depth] = row.node.key;
    if (visible) out.push(row);
  }
  return out;
}

function NodeStatusChip({ node }: { node: ProcessNode }) {
  const { t } = useI18n();
  const label = t(`resources.status.${node.status}`);
  return (
    <span className={`res-status res-status--${node.status}`} title={node.note ?? label}>
      {label}
    </span>
  );
}

function ServiceChips({ services }: { services: ProcessService[] }) {
  const { t } = useI18n();
  if (services.length === 0) return null;
  return (
    <span className="res-arch-services">
      {services.map((service) => (
        <span key={service.key} className="res-arch-service">
          {t(`resources.service.${service.key}`)}
          {service.count && service.count.value !== null ? ` · ${formatCount(service.count.value)}` : ""}
        </span>
      ))}
    </span>
  );
}

function NodeCard({
  node,
  services,
  selected,
  onSelect,
}: {
  node: ProcessNode;
  services: ProcessService[];
  selected?: boolean;
  onSelect?: () => void;
}) {
  const { t } = useI18n();
  const missing = node.status === "unavailable";
  return (
    <button
      type="button"
      className={`res-arch-node${missing ? " res-arch-node--missing" : ""}${selected ? " is-selected" : ""}`}
      onClick={onSelect}
      disabled={!onSelect}
      aria-pressed={onSelect ? selected : undefined}
      title={t(`resources.role.${node.role}.note`)}
    >
      <span className="res-arch-node-head">
        <span className="res-arch-node-title">{t(`resources.role.${node.role}`)}</span>
        <span className="res-arch-node-pid">
          <span className="res-arch-k">pid</span> {pidText(node.pid)}
        </span>
        <NodeStatusChip node={node} />
      </span>
      <span className="res-arch-node-metrics">
        <span title={`${node.cpu.source}${node.cpu.note ? ` · ${node.cpu.note}` : ""}`}>
          {t("resources.totals.cpu")} {formatMetric(node.cpu)}
        </span>
        <span title={`${node.rss.source}${node.rss.note ? ` · ${node.rss.note}` : ""}`}>
          {t("resources.totals.memory")} {formatMetric(node.rss)}
        </span>
      </span>
      {node.role === "executor" && (node.generation || node.sessionId) ? (
        <span className="res-arch-node-gen">
          {node.sessionId ? <span className="res-arch-gen">{node.sessionId.slice(0, 8)}</span> : null}
          {node.generation ? <span className="res-arch-gen">{`gen ${node.generation.slice(0, 8)}`}</span> : null}
        </span>
      ) : null}
      <ServiceChips services={services} />
    </button>
  );
}

function ArchLink({ label, note }: { label: string; note?: string }) {
  return (
    <span className="res-arch-link" title={note}>
      <ResourceGlyph name="radio" size={11} />
      <span className="res-arch-link-label">{label}</span>
    </span>
  );
}

export function ResourceArchitecture({ section }: { section: ProcessTreeSection }) {
  const { t } = useI18n();
  const rows = useMemo(() => buildTree(section), [section]);
  // Expanded rows are the reader's own state: the runtime and the launcher
  // start expanded (the executors under the launcher are the section's
  // subject), everything deeper — the ancestry chain above the web server —
  // starts collapsed.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(["runtime", "launcher"]));
  const [selectedExecutor, setSelectedExecutor] = useState<string | null>(null);
  const shownRows = useMemo(() => visibleRows(rows, expanded), [rows, expanded]);

  const toggle = (key: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const servicesByHost = useMemo(() => {
    const map = new Map<string, ProcessService[]>();
    for (const service of section.services) {
      const list = map.get(service.host) ?? [];
      list.push(service);
      map.set(service.host, list);
    }
    return map;
  }, [section.services]);

  const byKey = useMemo(() => new Map(section.nodes.map((node) => [node.key, node])), [section.nodes]);
  const webNode = byKey.get("web");
  const runtimeNode = byKey.get("runtime");
  const launcherNode = byKey.get("launcher");
  const chain = section.nodes.filter((node) => node.role === "gateway" || node.role === "web-launcher" || node.role === "parent");
  const executors = section.nodes.filter((node) => node.role === "executor");
  const children = section.nodes.filter((node) => node.key.startsWith("child-"));
  const totals = section.totals;
  const seatbelt = section.strict;

  const selected = selectedExecutor ? byKey.get(selectedExecutor) : null;

  return (
    <div className="res-arch">
      {/* The legend: the four visual ideas, named once. */}
      <div className="res-arch-legend">
        <span className="res-arch-legend-item"><span className="res-arch-key res-arch-key--process" aria-hidden="true" />{t("resources.arch.legend.process")}</span>
        <span className="res-arch-legend-item"><span className="res-arch-key res-arch-key--service" aria-hidden="true" />{t("resources.arch.legend.service")}</span>
        <span className="res-arch-legend-item"><span className="res-arch-key res-arch-key--zone" aria-hidden="true" />{t("resources.arch.legend.sandbox")}</span>
        <span className="res-arch-legend-item"><span className="res-arch-key res-arch-key--link" aria-hidden="true" />{t("resources.arch.legend.rpc")}</span>
      </div>

      {/* The diagram: the processes, the links that connect them, the sandbox
          that confines them, and the services that live inside them. Live
          values (pids, counts) ride in; the shape is the architecture. */}
      <div className="res-arch-flow">
        <div className="res-arch-node res-arch-node--browser" title={t("resources.arch.browser.note")}>
          <span className="res-arch-node-head">
            <span className="res-arch-node-title">{t("resources.arch.browser")}</span>
          </span>
          <span className="res-arch-node-note">{t("resources.arch.browser.note")}</span>
        </div>
        <ArchLink label={t("resources.arch.link.browser-web")} />
        {webNode ? (
          <>
            {chain.length > 0 ? (
              <span className="res-arch-chain" title={t("resources.arch.host-chain.note")}>
                {t("resources.arch.host-chain")}:{" "}
                {chain.map((node) => `${t(`resources.role.${node.role}`)} ${pidText(node.pid)}`).join(" → ")}
              </span>
            ) : section.processInfoUnavailable ? (
              <span className="res-arch-chain res-arch-chain--missing" title={section.processInfoUnavailable}>{t("resources.arch.host-chain")}: {UNAVAILABLE_MARK}</span>
            ) : null}
            <NodeCard node={webNode} services={servicesByHost.get("web") ?? []} />
          </>
        ) : null}
        <ArchLink label={t("resources.arch.link.web-runtime")} note={t("resources.arch.link.web-runtime.note")} />
        {runtimeNode ? <NodeCard node={runtimeNode} services={servicesByHost.get("runtime") ?? []} /> : null}
        <ArchLink label={t("resources.arch.link.runtime-launcher")} note={t("resources.arch.link.runtime-launcher.note")} />
        {launcherNode ? <NodeCard node={launcherNode} services={servicesByHost.get("launcher") ?? []} /> : null}
        <div className={`res-arch-zone${seatbelt ? "" : " res-arch-zone--off"}`}>
          <span className="res-arch-zone-title">
            <ResourceGlyph name="layers" size={12} />
            {seatbelt ? t("resources.arch.zone.sandbox") : t("resources.arch.zone.nosandbox")}
          </span>
          <span className="res-arch-zone-note">{t("resources.arch.zone.note")}</span>
          <div className="res-arch-zone-body">
            <div className="res-arch-group">
              <span className="res-arch-group-title">
                {t("resources.arch.executors-title")}
                <span className="res-arch-count">{formatCount(executors.length)}</span>
              </span>
              {executors.length === 0 ? (
                <span className="res-arch-empty">{t("resources.arch.executors-empty")}</span>
              ) : (
                <span className="res-arch-executors">
                  {executors.map((node) => (
                    <NodeCard
                      key={node.key}
                      node={node}
                      services={servicesByHost.get(node.key) ?? []}
                      selected={selectedExecutor === node.key}
                      onSelect={() => setSelectedExecutor(selectedExecutor === node.key ? null : node.key)}
                    />
                  ))}
                </span>
              )}
            </div>
            <div className="res-arch-group">
              <span className="res-arch-group-title">
                {t("resources.arch.children-title")}
                <span className="res-arch-count">{formatCount(children.length)}</span>
              </span>
              {children.length === 0 ? (
                <span className="res-arch-empty">{t("resources.arch.children-empty")}</span>
              ) : (
                <span className="res-arch-children">
                  {children.slice(0, 12).map((node) => (
                    <span key={node.key} className="res-arch-child" title={`${t(`resources.role.${node.role}.note`)}${node.comm ? ` · ${node.comm}` : ""}`}>
                      {t(`resources.role.${node.role}`)} · pid {pidText(node.pid)}
                      {node.cpu.value !== null ? ` · ${formatMetric(node.cpu)}` : ""}
                    </span>
                  ))}
                  {children.length > 12 ? <span className="res-arch-empty">{t("resources.arch.children-more", { count: formatCount(children.length - 12) })}</span> : null}
                </span>
              )}
            </div>
          </div>
          {section.launcherUnavailableReason && !section.launcherAvailable ? (
            <span className="res-arch-zone-reason">{section.launcherUnavailableReason}</span>
          ) : null}
        </div>
      </div>

      {/* Selected executor detail: the session and generation facts, and the
          honest statement that its endpoint is generation-owned. */}
      {selected ? (
        <div className="res-arch-detail" role="status">
          <span className="res-arch-detail-title">{t("resources.arch.detail")}</span>
          <div className="res-arch-detail-rows">
            <span><b>{t("resources.tree.session")}</b>{selected.sessionId ?? UNAVAILABLE_MARK}</span>
            <span><b>{t("resources.tree.generation")}</b>{selected.generation ?? UNAVAILABLE_MARK}</span>
            <span><b>{t("resources.arch.detail.state")}</b>{t(`resources.status.${selected.status}`)}</span>
            <span><b>{t("resources.arch.detail.sandbox")}</b>{t(`resources.sandbox.${selected.sandbox}`)}</span>
            <span><b>{t("resources.tree.uptime")}</b>{selected.uptimeMs && selected.uptimeMs.value !== null ? formatDuration(selected.uptimeMs.value) : UNAVAILABLE_MARK}</span>
            <span><b>{t("resources.tree.commands")}</b>{selected.work.bashRuns === null ? UNAVAILABLE_MARK : formatCount(selected.work.bashRuns)}</span>
            <span><b>{t("resources.tree.tools")}</b>{selected.work.toolRuns === null ? UNAVAILABLE_MARK : formatCount(selected.work.toolRuns)}</span>
            <span><b>{t("resources.tree.pending")}</b>{selected.work.pending === null ? UNAVAILABLE_MARK : formatCount(selected.work.pending)}</span>
            {selected.startedAt ? <span><b>{t("resources.arch.detail.started")}</b>{formatTime(selected.startedAt)}</span> : null}
            {selected.comm ? <span><b>{t("resources.arch.detail.comm")}</b>{selected.comm}</span> : null}
          </div>
          <span className="res-arch-detail-endpoint">{t("resources.tree.endpoint")}</span>
          {selected.status === "idle" || selected.status === "unavailable" ? (
            <span className="res-arch-detail-note">{t("resources.tree.unavailable-note")}</span>
          ) : null}
        </div>
      ) : null}

      {/* The live process tree: every real pid this app can name, linked by
          ppid, with the counters' sources on hover. */}
      <div className="res-tree" title={t("resources.tree.cpu.tip")}>
        <div className="res-tree-head">
          <span aria-hidden="true" />
          <span>{t("resources.arch.legend.process")}</span>
          <span>pid</span>
          <span className="res-tree-col--ppid">ppid</span>
          <span>{t("resources.totals.cpu")}</span>
          <span>RSS</span>
          <span aria-hidden="true" />
        </div>
        {shownRows.map((row) => {
          const { node, depth, hasChildren } = row;
          const open = expanded.has(node.key);
          return (
            <div key={node.key}>
              <div className={`res-tree-row${node.status === "unavailable" ? " res-tree-row--missing" : ""}${node.role === "executor" ? " res-tree-row--executor" : ""}`} style={{ paddingLeft: `${depth * 16}px` }}>
                {hasChildren ? (
                  <button
                    type="button"
                    className="res-tree-toggle"
                    onClick={() => toggle(node.key)}
                    aria-expanded={open}
                    aria-label={`${open ? t("resources.tree.collapse") : t("resources.tree.expand")} ${t(`resources.role.${node.role}`)}`}
                  >
                    <ResourceGlyph name="chevron" size={11} className={open ? "res-glyph--open" : undefined} />
                  </button>
                ) : (
                  <span className="res-tree-toggle res-tree-toggle--leaf" aria-hidden="true" />
                )}
                <span className="res-tree-name" title={t(`resources.role.${node.role}.note`)}>
                  {t(`resources.role.${node.role}`)}
                  {node.role === "executor" && node.sessionId ? <span className="res-tree-session">{node.sessionId.slice(0, 8)}</span> : null}
                  {node.generation ? <span className="res-tree-session">{`gen ${node.generation.slice(0, 8)}`}</span> : null}
                  {node.comm ? <span className="res-tree-comm">{node.comm.split("/").pop()}</span> : null}
                </span>
                <span className="res-tree-pid">{pidText(node.pid)}</span>
                <span className="res-tree-pid res-tree-col--ppid">{pidText(node.ppid)}</span>
                <span className="res-tree-num" title={`${node.cpu.source}${node.cpu.note ? ` · ${node.cpu.note}` : ""}`}>{formatMetric(node.cpu)}</span>
                <span className="res-tree-num" title={`${node.rss.source}${node.rss.note ? ` · ${node.rss.note}` : ""}`}>{formatMetric(node.rss)}</span>
                <NodeStatusChip node={node} />
              </div>
              {node.role === "executor" && selectedExecutor === node.key ? (
                <div className="res-tree-detail">
                  {t("resources.tree.endpoint")} · {t("resources.arch.detail.sandbox")} {t(`resources.sandbox.${node.sandbox}`)}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {/* The accounting: per-scope figures and the application total, each
          family summed from one source, the method stated in the footnote. */}
      <div className="res-arch-totals">
        <span className="res-arch-group-title">{t("resources.totals.title")}</span>
        <div className="res-arch-totals-grid">
          <span className="res-arch-total">
            <b>{t("resources.totals.web")}</b>
            <span>{formatMetric(totals.webCpu)} · {formatMetric(totals.webRss)}</span>
          </span>
          <span className="res-arch-total">
            <b>{t("resources.totals.runtime")}</b>
            <span>{formatMetric(totals.runtimeCpu)} · {formatMetric(totals.runtimeRss)}</span>
          </span>
          <span className="res-arch-total">
            <b>{t("resources.totals.tree")}</b>
            <span title={totals.treeRss.note ?? ""}>{formatMetric(totals.treeCpu)} · {formatMetric(totals.treeRss)}</span>
          </span>
          <span className="res-arch-total res-arch-total--app">
            <b>{t("resources.totals.app")}</b>
            <span title={totals.appRss.note ?? ""}>{formatMetric(totals.appCpu)} · {formatMetric(totals.appRss)}</span>
          </span>
        </div>
        {section.truncated ? <span className="res-arch-zone-note">{t("resources.totals.truncated")}</span> : null}
        <p className="res-card-note">{t("resources.totals.note")}</p>
      </div>

      {/* Lifecycle and isolation: the two explanations, as compact rows. */}
      <div className="res-arch-cols">
        <div className="res-arch-col">
          <span className="res-arch-group-title">{t("resources.lifecycle.title")}</span>
          <ol className="res-arch-steps">
            <li>{t("resources.lifecycle.step.creation")}</li>
            <li>{t("resources.lifecycle.step.connection")}</li>
            <li>{t("resources.lifecycle.step.execution")}</li>
            <li>{t("resources.lifecycle.step.rotation")}</li>
            <li>{t("resources.lifecycle.step.cleanup")}</li>
          </ol>
          <p className="res-card-note">{t("resources.lifecycle.note")}</p>
        </div>
        <div className="res-arch-col">
          <span className="res-arch-group-title">{t("resources.isolation.title")}</span>
          <ul className="res-arch-points">
            <li>{t("resources.isolation.profile")}</li>
            <li>{t("resources.isolation.boundary")}</li>
            <li>{t("resources.isolation.immutable")}</li>
            <li>{t("resources.isolation.host")}</li>
            <li className={seatbelt ? undefined : "res-arch-point--off"}>{t("resources.isolation.platform")}</li>
            <li>{t("resources.isolation.no-secrets")}</li>
          </ul>
        </div>
      </div>
    </div>
  );
}
