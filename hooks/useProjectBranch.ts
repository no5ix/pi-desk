"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The git branch of the project the header shows.
 *
 * A selected session already carries it (`SessionInfo.branch`, filled by
 * attachSessionProjectInfo in lib/session-reader.ts). A fresh composer has no session
 * yet, so its project branch comes from the worktree endpoint, which computes it with
 * the server's 60-second project cache. This hook keeps a matching client-side cache so
 * switching between projects in one screen does not refetch.
 *
 * Null means "no branch to show": a non-git folder, a detached HEAD, a cwd the file
 * allow-list refuses, or a fetch that failed. The header shows nothing in every case.
 *
 * The label is re-read on a timer, because the branch it names is not ours to
 * keep: a `git switch` in a terminal, an IDE, or another agent moves the
 * checkout under us and a header that keeps saying `main` is simply lying. The
 * cheap `/api/worktrees/branch` read is one short `git rev-parse` with no
 * server cache in front of it, so the poll is cheap on both sides; a hidden tab
 * is skipped, and `setBranch` is called only when the name actually changed, so
 * the tick does not re-render the shell every few seconds.
 *
 * `seed` is the name the caller already has for the folder (a session row carries
 * `SessionInfo.branch`, read off the server's 60-second project cache). It is the label shown
 * while the first live read is in flight, and the poll replaces it — the poll, not the seed, is
 * the truth. A conversation whose own agent runs `git switch` is exactly the case that needs
 * it: the seed is the branch from before the switch, so the seed is read when the effect
 * (re)starts and is NEVER a dependency. A session-list refresh hands a new seed naming the old
 * branch; re-running the effect on it reloads the server's cached project endpoint and puts the
 * old name back on the header between polls — the flip the 3s poll exists to prevent, measured
 * as the header taking ~8s to settle on the new name.
 */

const CLIENT_CACHE_TTL_MS = 60_000;
/** How often the header re-reads the branch of the folder it is showing. */
const POLL_INTERVAL_MS = 3_000;

interface WorktreesResponse {
  isGit?: boolean;
  branch?: string | null;
  projectRoot?: string;
  currentWorktreePath?: string | null;
  worktrees?: { path: string; branch: string | null; isMain: boolean }[];
}

const cache = new Map<string, { branch: string | null; at: number }>();

export interface ProjectIdentity {
  /** The folder this identity was read for. The read is async and survives a
   *  cwd change (the label must not vanish between projects), so this is how a
   *  consumer tells an identity about the folder it is looking at from the
   *  previous folder's answer — a write keyed by a lagging root records one
   *  project's checkout under another project's name. */
  cwd: string | null;
  /** The repository's main checkout, which is the project a worktree belongs to. Null
   *  for a folder that is not a git repository. */
  projectRoot: string | null;
  /** True when the folder is a linked worktree, not the checkout itself. */
  isWorktree: boolean;
}

const NO_IDENTITY: ProjectIdentity = { cwd: null, projectRoot: null, isWorktree: false };

/**
 * The identity out of the worktrees payload: the endpoint names the current checkout,
 * and that entry is linked when it is not the main one. A linked worktree answers with
 * the repository's root, so this is where a folder like
 * `tab-to-find-worktrees/fix-x` becomes the project `tab-to-find` — the name the header
 * and the composer show, with the worktree glyph in front of it.
 */
export function readProjectIdentity(data: WorktreesResponse): Omit<ProjectIdentity, "cwd"> {
  const current = (data.worktrees ?? []).find((entry) => entry.path === data.currentWorktreePath);
  const projectRoot = typeof data.projectRoot === "string" && data.projectRoot ? data.projectRoot : null;
  return { projectRoot, isWorktree: current !== undefined && current.isMain === false };
}

const identityCache = new Map<string, { value: ProjectIdentity; at: number }>();

/** Forget a folder's identity, e.g. after a worktree is created or removed. */
export function invalidateProjectIdentity(cwd: string): void {
  identityCache.delete(cwd);
}

/**
 * Which project a folder belongs to, and whether it is a linked worktree.
 *
 * A folder's identity does not move under a running session the way a branch name
 * does, so this is read once and cached on both sides (the endpoint answers from the
 * server's 60-second project cache); the branch keeps its own uncached poll.
 */
export function useProjectIdentity(cwd: string | null | undefined): ProjectIdentity {
  // The first render says nothing, so it matches the server's HTML; the label updates
  // once the payload answers (and the sidebar's project tree already names the project).
  const [identity, setIdentity] = useState<ProjectIdentity>(NO_IDENTITY);

  useEffect(() => {
    if (!cwd) {
      setIdentity(NO_IDENTITY);
      return;
    }
    const fresh = identityCache.get(cwd);
    if (fresh && Date.now() - fresh.at < CLIENT_CACHE_TTL_MS) {
      setIdentity(fresh.value);
      return;
    }
    let current = true;
    void fetch(`/api/worktrees?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<WorktreesResponse>) : null))
      .then((data) => (data ? { ...readProjectIdentity(data), cwd } : NO_IDENTITY))
      .catch(() => NO_IDENTITY)
      .then((value) => {
        identityCache.set(cwd, { value, at: Date.now() });
        if (current) setIdentity(value);
      })
      // The tail is the chain's only unhandled step. `setIdentity` renders, and a render that
      // throws rejects this promise with nobody left holding it — the browser reports that as
      // `unhandledRejection`, and in WebKit a rejection of a request the page cancelled reads as
      // `Canceled: Canceled`, the dev overlay's `Runtime Canceled`. The branch chip is not the
      // place to report a render failure; the shell's own error surface is.
      .catch(() => undefined);
    return () => { current = false; };
  }, [cwd]);

  return identity;
}

const inflight = new Map<string, Promise<string | null>>();

/** Drop one project's cached branch, e.g. after a branch switch. */
export function invalidateProjectBranch(cwd: string): void {
  cache.delete(cwd);
}

function loadProjectBranch(cwd: string): Promise<string | null> {
  const running = inflight.get(cwd);
  if (running) return running;
  const request = fetch(`/api/worktrees?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" })
    .then((response) => (response.ok ? (response.json() as Promise<WorktreesResponse>) : null))
    .then((data) => {
      if (!data || data.isGit !== true) return null;
      return typeof data.branch === "string" && data.branch ? data.branch : null;
    })
    .catch(() => null)
    .then((branch) => {
      inflight.delete(cwd);
      cache.set(cwd, { branch, at: Date.now() });
      return branch;
    });
  inflight.set(cwd, request);
  return request;
}

/** The uncached read: one short git call server-side, so a branch switched
 *  outside the app shows up within a tick. Failures keep the last known name. */
function refreshProjectBranch(cwd: string): Promise<string | null> {
  return fetch(`/api/worktrees/branch?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" })
    .then((response) => (response.ok ? (response.json() as Promise<WorktreesResponse>) : null))
    .then((data) => {
      if (!data || typeof data.branch !== "string" || !data.branch) return null;
      return data.branch;
    })
    .catch(() => null)
    .then((branch) => {
      // Only a read that answered a name (or an explicit null from a detached
      // HEAD) refreshes the cache; a request that failed leaves the entry alone.
      cache.set(cwd, { branch, at: Date.now() });
      return branch;
    });
}

export function useProjectBranch(cwd: string | null | undefined, seed?: string | null): string | null {
  // First render matches the server, always. The client-side cache is warm only after a
  // fetch, and the server never ran one, so seeding from it would make a hydration render
  // show a branch the HTML does not contain — React then throws the whole subtree away.
  const [branch, setBranch] = useState<string | null>(null);
  // The seed is a label, not an input: it is read when the effect (re)starts for a folder, and
  // keeping it out of the effect's dependencies is what stops the session row's cached name
  // from landing on the header after the poll has moved past it.
  const seedRef = useRef<string | null>(seed ?? null);
  useEffect(() => {
    seedRef.current = seed ?? null;
  }, [seed]);

  useEffect(() => {
    if (!cwd) {
      setBranch(null);
      return;
    }
    let current = true;
    const apply = (value: string | null) => {
      if (current) setBranch((previous) => (previous === value ? previous : value));
    };
    const fresh = cache.get(cwd);
    if (fresh && Date.now() - fresh.at < CLIENT_CACHE_TTL_MS) {
      setBranch(fresh.branch);
    } else {
      // The caller's own name for the folder — a selected session carries the branch its file
      // was read with. The live read is the answer; this is the label kept while it is in
      // flight, so a chip does not blink out and back on every conversation opened.
      if (seedRef.current) setBranch(seedRef.current);
      // `apply` renders, so a render failure rejects this tail with nobody holding it; a promise
      // the page drops (this hook re-runs on every folder switch) is exactly how a browser ends
      // up reporting `unhandledRejection` — WebKit names a cancelled request `Canceled`.
      void loadProjectBranch(cwd).then(apply).catch(() => undefined);
    }
    const poll = () => {
      // A background tab does not show the label, so it does not need it fresh.
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void refreshProjectBranch(cwd).then(apply).catch(() => undefined);
    };
    const timer = setInterval(poll, POLL_INTERVAL_MS);
    // Coming back to the tab is exactly when the name has usually moved.
    const onVisible = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") poll();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
    return () => {
      current = false;
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
    };
    // The seed is deliberately NOT a dependency (see the header): a new seed for the same
    // folder is the row's cached name, not news about the checkout.
  }, [cwd]);

  return branch;
}
