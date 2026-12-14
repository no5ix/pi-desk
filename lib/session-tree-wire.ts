// The wire format of a session tree: one flat node per entry, never nesting.
//
// `SessionManager.getTree()` returns a nested tree with one node per entry, so a real session's
// tree is a chain as long as the session - thousands of levels for a long one. Nesting that over a
// socket fails in two measured ways, both of which looked like a broken session rather than a
// broken wire:
//
//   - `JSON.stringify` recurses, and a 5000-level chain throws `RangeError: Maximum call stack
//     size exceeded` in the runtime process while it serializes the answer.
//   - Any walk that bounds its own depth (the wire sanitizer had `maxDepth = 12`) silently replaces
//     a deep node's `children` with a marker string, and the route that projects the tree then
//     reads a character of that string as a tree node: "Cannot read properties of undefined
//     (reading 'length')".
//
// So the wire carries the tree as a list: every node names its id, its parent, its children by id,
// and its label. The shape is shallow no matter how long the session is, each entry is serialized
// once (the SDK's tree nodes hold the very objects `getEntries()` returns, so a nested tree sent
// them twice), and the client rebuilds the nested nodes the routes already read.
//
// Both directions are iterative and both are here, so the two halves of one format cannot drift.

import type { BranchPreview } from "./types.ts";

/** One node of the SDK's `getTree()` answer, structurally: what this module touches. */
export interface SessionTreeWireNode {
  entry: { id: string; parentId?: string | null; timestamp?: string } & Record<string, unknown>;
  children: SessionTreeWireNode[];
  label?: string;
  labelTimestamp?: string;
  /** Projection extras: the ids a contracted chain swallowed, and the bounded preview
   *  of the chain's first message. Branch rows read both; the wire must carry them. */
  compressedEntryIds?: string[];
  branchPreview?: BranchPreview;
}

/** One node on the wire. `children` are entry ids, in the source's order. */
export interface FlatSessionTreeNode {
  id: string;
  parentId: string | null;
  children: string[];
  label?: string;
  labelTimestamp?: string;
  compressedEntryIds?: string[];
  branchPreview?: BranchPreview;
}

/**
 * Flatten a nested session tree, in pre-order.
 *
 * Pre-order matters: rebuilding attaches a parent's children in the order they appear in the list,
 * and `getTree()` has already sorted each node's children by timestamp.
 */
export function flattenSessionTree(roots: readonly SessionTreeWireNode[]): FlatSessionTreeNode[] {
  const flat: FlatSessionTreeNode[] = [];
  const emitted = new Set<string>();
  const stack: SessionTreeWireNode[] = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);

  while (stack.length > 0) {
    const node = stack.pop()!;
    const id = node?.entry?.id;
    if (typeof id !== "string" || emitted.has(id)) continue;
    emitted.add(id);

    const childIds: string[] = [];
    for (const child of node.children ?? []) {
      const childId = child?.entry?.id;
      if (typeof childId === "string" && childId !== id && !emitted.has(childId)) childIds.push(childId);
    }

    flat.push({
      id,
      parentId: typeof node.entry.parentId === "string" ? node.entry.parentId : null,
      children: childIds,
      ...(typeof node.label === "string" ? { label: node.label } : {}),
      ...(typeof node.labelTimestamp === "string" ? { labelTimestamp: node.labelTimestamp } : {}),
      ...(Array.isArray(node.compressedEntryIds) && node.compressedEntryIds.length
        ? { compressedEntryIds: node.compressedEntryIds }
        : {}),
      ...(node.branchPreview ? { branchPreview: node.branchPreview } : {}),
    });

    // Reverse, so the first child is the next one off the stack.
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i];
      const childId = child?.entry?.id;
      if (typeof childId === "string" && !emitted.has(childId)) stack.push(child);
    }
  }

  return flat;
}

/**
 * Rebuild nested tree nodes from the flat list, pairing each node with the entry of the same id
 * from the same answer.
 *
 * The result is the shape `getTree()` gives: `{ entry, children }`, plus the resolved label when
 * the session has one. Roots are the nodes no other node lists as a child, which is the SDK's own
 * rule for a first entry, a self-parented entry, and an orphan whose parent is gone.
 */
export function rebuildSessionTree(
  flat: readonly FlatSessionTreeNode[],
  entries: readonly unknown[],
): SessionTreeWireNode[] {
  const entryById = new Map<string, unknown>();
  for (const entry of entries) {
    const id = (entry as { id?: unknown } | null)?.id;
    if (typeof id === "string" && !entryById.has(id)) entryById.set(id, entry);
  }

  const nodes = new Map<string, SessionTreeWireNode>();
  for (const node of flat) {
    const entry = entryById.get(node.id);
    // A node whose entry is not in the answer has nothing to show: the chat renders entries, and a
    // tree row with no entry would be a row that opens nothing.
    if (entry === undefined || nodes.has(node.id)) continue;
    nodes.set(node.id, {
      entry: entry as SessionTreeWireNode["entry"],
      children: [],
      ...(typeof node.label === "string" ? { label: node.label } : {}),
      ...(typeof node.labelTimestamp === "string" ? { labelTimestamp: node.labelTimestamp } : {}),
      ...(Array.isArray(node.compressedEntryIds) && node.compressedEntryIds.length
        ? { compressedEntryIds: node.compressedEntryIds }
        : {}),
      ...(node.branchPreview ? { branchPreview: node.branchPreview } : {}),
    });
  }

  const childIds = new Set<string>();
  for (const node of flat) {
    const parent = nodes.get(node.id);
    if (!parent) continue;
    for (const childId of node.children) {
      if (childId === node.id) continue;
      const child = nodes.get(childId);
      if (!child) continue;
      parent.children.push(child);
      childIds.add(childId);
    }
  }

  const roots: SessionTreeWireNode[] = [];
  for (const node of flat) {
    if (!nodes.has(node.id) || childIds.has(node.id)) continue;
    roots.push(nodes.get(node.id)!);
  }
  return roots;
}
