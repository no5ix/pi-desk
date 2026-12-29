/**
 * The chips on a commit row: where this commit is.
 *
 * git puts a ref on the commit it points at, so a row that carries both
 * `feat/x` and `origin/feat/x` is the branch and its remote **at the same
 * checkpoint** — the pair is one fact, and the reader wants it as one:
 * `origin & feat/x`, in a border colour that says "nothing to push". Two remotes
 * at the same checkpoint join in too (`origin, upstream & feat/x`).
 *
 * Kept out of the component because the pairing is the behaviour, and a test can
 * read it without a browser.
 */
export interface CommitRef {
  type: string;
  name: string;
}

export interface RefChip {
  key: string;
  label: string;
  /** The class suffix the chip is drawn with, plus `is-synced` when it is a pair. */
  className: string;
  synced: boolean;
  /** The glyph the component draws before the label. Only `"tag"` exists: a tag's
   *  name is shaped like a branch's (`backup/wt-sync-…`), so the border alone did not
   *  say *tag* and the reader read a tag as an unpushed branch. */
  icon?: "tag";
}

/**
 * One row of the tip a chip opens: what the ref is, and its full name.
 *
 * A chip is a row's one-line summary — `origin & feat/x`, cut to the column's width —
 * and the cut is where the reading stops: a long branch name loses its end, and a
 * checkpoint with four refs on it shows one chip that says `origin & test-merge/…`.
 * The tip is the checkpoint read whole: every ref git put on this commit, in full,
 * each named by what it is.
 */
export interface RefTipRow {
  key: string;
  /** `"HEAD" | "local" | "remote" | "tag"` — the word the component translates. */
  kind: "HEAD" | "local" | "remote" | "tag";
  name: string;
}

const TIP_KIND_ORDER: Record<RefTipRow["kind"], number> = { HEAD: 0, local: 1, remote: 2, tag: 3 };

/** Every ref on the commit, in the order the tip reads them, and never twice. */
export function refTipRows(refs: CommitRef[]): RefTipRow[] {
  const rows: RefTipRow[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const kind: RefTipRow["kind"] = ref.type === "HEAD"
      ? "HEAD"
      : ref.type === "tag"
        ? "tag"
        : ref.type === "remote-branch"
          ? "remote"
          : "local";
    const key = `${kind}:${ref.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ key, kind, name: ref.name });
  }
  return rows.sort((a, b) => TIP_KIND_ORDER[a.kind] - TIP_KIND_ORDER[b.kind]);
}

const CHIP_CLASS: Record<string, string> = {
  HEAD: "git-ref-HEAD",
  branch: "git-ref-branch",
  tag: "git-ref-tag",
};

function remotePrefix(name: string): { remote: string; branch: string } | null {
  const slash = name.indexOf("/");
  if (slash <= 0) return null;
  return { remote: name.slice(0, slash), branch: name.slice(slash + 1) };
}

/**
 * Is this chip the ref `Locate` jumped to?
 *
 * A chip is a summary, so the pair `origin & feat` is the branch *and* its remote at
 * the same checkpoint: locating `origin/feat` is that chip, and locating `feat` is
 * that chip too. The plain chips (`feat`, `origin/feat`, a tag) match by name.
 */
export function chipMatchesRef(chip: RefChip, refName: string): boolean {
  const wanted = refName.trim();
  if (!wanted) return false;
  const label = chip.label.trim();
  if (label === wanted) return true;
  const parts = label.split(" & ");
  if (parts.length < 2) {
    // A remote-tracking chip (`origin/feat/x`) of the checked-out branch: the
    // remote copy of that branch says where it stands on the remote side too,
    // so the chip matches and wears the current-branch border colour.
    if (chip.className === "git-ref-remote") {
      const remote = remotePrefix(label);
      return remote !== null && remote.branch === wanted;
    }
    return false;
  }
  const suffix = parts.slice(1).join(" & ");
  if (suffix === wanted) return true;
  return parts[0]!
    .split(",")
    .map((remote) => remote.trim())
    .some((remote) => `${remote}/${suffix}` === wanted);
}

export function refChips(refs: CommitRef[]): RefChip[] {
  const locals = refs.filter((ref) => ref.type === "branch").map((ref) => ref.name);
  const localSet = new Set(locals);
  // The remote refs whose branch half is a local branch on this same commit.
  const remotesOf = new Map<string, string[]>();
  for (const ref of refs) {
    if (ref.type !== "remote-branch") continue;
    const parts = remotePrefix(ref.name);
    if (!parts || !localSet.has(parts.branch)) continue;
    const list = remotesOf.get(parts.branch) ?? [];
    if (!list.includes(parts.remote)) list.push(parts.remote);
    remotesOf.set(parts.branch, list);
  }

  const chips: RefChip[] = [];
  const consumed = new Set<string>();
  for (const ref of refs) {
    if (consumed.has(`${ref.type}:${ref.name}`)) continue;
    if (ref.type === "remote-branch") {
      const parts = remotePrefix(ref.name);
      if (parts && localSet.has(parts.branch)) {
        // The pair is drawn once, where it first appears.
        const firstLocalIndex = refs.findIndex(
          (other) => other.type === "branch" && other.name === parts.branch,
        );
        const appearsFirst = firstLocalIndex >= 0 && firstLocalIndex < refs.indexOf(ref);
        const remotes = remotesOf.get(parts.branch) ?? [];
        if (!appearsFirst) {
          chips.push({
            key: `synced-${parts.branch}`,
            label: `${remotes.join(", ")} & ${parts.branch}`,
            className: "git-ref-branch is-synced",
            synced: true,
          });
        }
        for (const other of refs) {
          if (other.type === "branch" && other.name === parts.branch) consumed.add(`branch:${other.name}`);
          if (other.type === "remote-branch" && remotePrefix(other.name)?.branch === parts.branch) {
            consumed.add(`remote-branch:${other.name}`);
          }
        }
        continue;
      }
      consumed.add(`remote-branch:${ref.name}`);
      chips.push({ key: `remote-branch:${ref.name}`, label: ref.name, className: "git-ref-remote", synced: false });
      continue;
    }
    if (ref.type === "branch" && (remotesOf.get(ref.name)?.length ?? 0) > 0) {
      const remotes = remotesOf.get(ref.name) ?? [];
      chips.push({
        key: `synced-${ref.name}`,
        label: `${remotes.join(", ")} & ${ref.name}`,
        className: "git-ref-branch is-synced",
        synced: true,
      });
      consumed.add(`branch:${ref.name}`);
      for (const other of refs) {
        if (other.type === "remote-branch" && remotePrefix(other.name)?.branch === ref.name) {
          consumed.add(`remote-branch:${other.name}`);
        }
      }
      continue;
    }
    consumed.add(`${ref.type}:${ref.name}`);
    chips.push({
      key: `${ref.type}:${ref.name}`,
      label: ref.name,
      className: CHIP_CLASS[ref.type] ?? "git-ref-branch",
      synced: false,
      icon: ref.type === "tag" ? "tag" : undefined,
    });
  }
  return chips;
}
