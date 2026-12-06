/**
 * The metrics the dashboard reads **in the page**, because the things they count live in the page.
 *
 * Monaco's text models are a browser registry (`lib/editor/model-registry.ts`, on `globalThis` of
 * this document), and the diff widgets are created by this page's components. The server has no
 * model to count, so a snapshot that reported a number for them would be reporting a zero for a
 * fact it never observed. The dashboard's own read is the honest one, and it is nearly free: the
 * model registry's stats walk is a pass over the documents this page has open (tens, bounded by
 * `MAX_INACTIVE_MODELS`), and the diff registry is three counters.
 *
 * This page shares the document with the panel's editors — the app is a single page, so the counts
 * are the app's, not a copy of them. It reads them on the dashboard's cadence and never keeps a
 * history of them.
 */

import { diffEditorStats } from "../editor/diff-editor-registry.ts";
import { editorModelStats } from "../editor/model-registry.ts";
import type { Metric } from "./protocol.ts";

export interface ClientEditorMetrics {
  /** Documents the registry knows (open, parked, closed-owed-a-disposal). */
  documents: Metric;
  /** Documents an editor is showing. */
  active: Metric;
  /** Open documents with a live model and no editor on it — the count `MAX_INACTIVE_MODELS` bounds. */
  inactive: Metric;
  /** Documents whose model was given back and whose words are kept. */
  parked: Metric;
  /** Tabs closed while an editor still showed them, owed a disposal. Non-zero after an unmount is a leak. */
  closed: Metric;
  /** Models in Monaco's own registry: the number a leak moves. */
  monacoModels: Metric;
  /** Bytes of parked document text the page is holding. */
  parkedBytes: Metric;
  /** The parked-words budget in force. */
  maxParkedBytes: Metric;
  /** Parked copies released (the byte budget, or a report that the words were a duplicate). */
  releasedParked: Metric;
  /** Parked copies the budget cannot buy back, because they are the only copy of unsaved words. */
  parkedProtectedBytes: Metric;
  /** Live Monaco diff widgets. Each owns a base and a modified model; Monaco cannot say which. */
  diffEditors: Metric;
  /** Diff widgets created and disposed since the page loaded — the pair the leak check compares. */
  diffEditorsCreated: Metric;
  diffEditorsDisposed: Metric;
}

function count(value: number, source: string, note?: string): Metric {
  return { value, state: "measured", unit: "count", source, ...(note ? { note } : {}) };
}

function bytes(value: number, source: string, note?: string): Metric {
  return { value, state: "measured", unit: "bytes", source, ...(note ? { note } : {}) };
}

/** One read of the page's editor registries. Called on the dashboard's cadence, never on a render. */
export function readClientEditorMetrics(): ClientEditorMetrics {
  const source = "lib/editor/model-registry.ts · this page";
  const stats = editorModelStats();
  const diff = diffEditorStats();
  return {
    documents: count(stats.documents, source),
    active: count(stats.active, source),
    inactive: count(stats.inactive, source, `bounded by MAX_INACTIVE_MODELS (${stats.maxInactiveModels})`),
    parked: count(stats.parked, source),
    closed: count(stats.closed, source, "disposals owed; non-zero after a page closes is a leak"),
    // The registry can only ask Monaco when the page has the module loaded (a stats read without
    // the module is a registry-side count), and -1 is that case. A number the page cannot name is
    // unavailable, never a zero.
    monacoModels: stats.monacoModels >= 0
      ? count(stats.monacoModels, "monaco.editor.getModels()", "includes each diff widget's two models")
      : { value: null, state: "unavailable", unit: "count", source, note: "Monaco is not loaded in this page, so its registry cannot be asked" },
    parkedBytes: bytes(stats.parkedBytes, source, "text the page keeps for documents with no live model"),
    maxParkedBytes: bytes(stats.maxParkedBytes, source),
    releasedParked: count(stats.releasedParked, source),
    parkedProtectedBytes: bytes(stats.parkedProtectedBytes, source, "the budget cannot release these: they are the only copy of unsaved words"),
    diffEditors: count(diff.live, "lib/editor/diff-editor-registry.ts · this page"),
    diffEditorsCreated: count(diff.created, "lib/editor/diff-editor-registry.ts · this page"),
    diffEditorsDisposed: count(diff.disposed, "lib/editor/diff-editor-registry.ts · this page"),
  };
}

export type ClientEditorMetricsMap = Record<number, ClientEditorMetrics>;
