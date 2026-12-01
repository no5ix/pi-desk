/**
 * The branches a commit row names, in the shape the **branches panel** reads.
 *
 * The `Locate` a branch row makes jumps the commits list. This is the same gesture
 * turned around: the reader is on a commit and asks which branches this checkpoint is
 * the tip of, and the answer is one menu row per ref the commit carries.
 *
 * The mapping is the behaviour, so it lives away from the component and a test can read
 * it without a browser. The ref git prints is not always the row's name:
 *
 *  - a local branch ref is a Local row of the same name (`refs/heads/…`);
 *  - a remote-tracking ref prints as `origin/feat`, but its row lives in the Remote
 *    section **under the short branch name** (`remote-rows.ts` — the short name is what
 *    the row's git calls take), so the row lookup carries the branch half and the menu
 *    label keeps the whole name the commit shows;
 *  - a tag is a Tags row (`refs/tags/…`);
 *  - `HEAD` is the checkout's pointer, not a row in the tree, and is skipped.
 *
 * The same ref twice (git spells a synced checkpoint both ways) collapses to one row.
 */
import type { CommitRef } from "./ref-chips";

/** Which section of the branches tree owns the row. */
export type BranchPanelSection = "local" | "remote" | "tag";

export interface BranchPanelTarget {
  section: BranchPanelSection;
  /** The row's name as the tree keys it — the **short** branch name for a remote ref. */
  name: string;
  /** The ref's own name: `refs/heads/…`, `refs/remotes/…`, `refs/tags/…`. */
  fullRef: string;
  /** The name the menu row prints, which is the name the commit's chip prints. */
  label: string;
  /** The remote a Remote row belongs to. */
  remote?: string;
}

const SECTION_ORDER: Record<BranchPanelSection, number> = { local: 0, remote: 1, tag: 2 };

/**
 * The press: a target, plus the stamp that makes it one-time work.
 *
 * The branches tree is **kept mounted** while the other page is on screen, but the
 * request travels through the panel above the two views, and a request that outlives the
 * press is read by every view that later mounts. The stamp is the press; the log's
 * `Locate` uses the same shape in the other direction (`locate-request-once.test.mjs`).
 */
export interface GitBranchRevealRequest extends BranchPanelTarget {
  stamp: number;
}

/** The tree's row identity: the section plus the row's name. */
export function branchPanelRowKey(section: BranchPanelSection, name: string): string {
  return `${section}:${name}`;
}

/** Every ref on the commit that has a row in the branches tree, in the tree's order. */
export function branchPanelTargets(refs: readonly CommitRef[]): BranchPanelTarget[] {
  const targets: BranchPanelTarget[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (!ref || typeof ref.name !== "string" || !ref.name) continue;
    let target: BranchPanelTarget | null = null;
    if (ref.type === "branch") {
      target = { section: "local", name: ref.name, fullRef: `refs/heads/${ref.name}`, label: ref.name };
    } else if (ref.type === "remote-branch") {
      const slash = ref.name.indexOf("/");
      const remote = slash > 0 ? ref.name.slice(0, slash) : "";
      const branch = slash > 0 ? ref.name.slice(slash + 1) : ref.name;
      if (!branch) continue;
      target = { section: "remote", name: branch, fullRef: `refs/remotes/${ref.name}`, label: ref.name, remote };
    } else if (ref.type === "tag") {
      target = { section: "tag", name: ref.name, fullRef: `refs/tags/${ref.name}`, label: ref.name };
    }
    if (!target) continue;
    const key = branchPanelRowKey(target.section, target.name);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(target);
  }
  return targets.sort(
    (a, b) =>
      SECTION_ORDER[a.section] - SECTION_ORDER[b.section]
      || a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" }),
  );
}
