"use client";

// Fork-owned: the sidebar's own "Add project" list. The sidebar's Projects tree is
// derived from the sessions on disk (lib/project-group.ts), so a folder the reader
// adds with the tree's "+" — a project with no conversations yet — produces no group
// and vanishes when nothing is written down: "I add a project and nothing shows up."
// The "+" records the picked root here, and the tree lists the sessionless roots as
// projects of their own, empty until the first session starts in them. The roots
// reach the shell through the sidebar's normal report, so every picker that mirrors
// the sidebar (the composer's project menu, the file list's Projects submenu) shows
// the project too.
//
// This is NOT the shell's `pi-web:added-projects` list (lib/added-projects.ts): that
// one remembers the folders the panel and the Git view opened, and those deliberately
// stay out of the sidebar and its pickers (a file-list folder pick is not a request
// to adopt a project). One user intent, one store.

import { useSyncExternalStore } from "react";
import { APP_PREF_KEYS, getPrefJson, removePref, setPrefJson } from "./app-prefs";
import {
  filterAddedProjectRoots,
  normalizeAddedProjects,
  projectKey,
  upsertAddedProject,
} from "./added-projects";
import { basenameOf, type ProjectGroup } from "./project-group";

const EMPTY: readonly string[] = Object.freeze([]);

const listeners = new Set<() => void>();
let cached: readonly string[] | null = null;

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function emit(): void {
  listeners.forEach((cb) => cb());
}

/** Added roots; one stable array per change so it can serve as the store snapshot. */
export function readSidebarAddedProjects(): readonly string[] {
  if (cached) return cached;
  cached = normalizeAddedProjects(getPrefJson<unknown>(APP_PREF_KEYS.sidebarAddedProjects));
  return cached;
}

function write(next: readonly string[]): void {
  cached = next;
  if (next.length === 0) removePref(APP_PREF_KEYS.sidebarAddedProjects);
  else setPrefJson(APP_PREF_KEYS.sidebarAddedProjects, [...next]);
  emit();
}

/**
 * Remember a folder the reader added through the sidebar's "+". Returns true when
 * the list changed. A blank path adds nothing; a folder already in the list (same
 * canonical path) is left where it is — re-adding the project the reader works in
 * every session must not churn the tree's order.
 */
export function addSidebarProjectRoot(cwd: string): boolean {
  const key = projectKey(cwd);
  if (!key) return false;
  const current = readSidebarAddedProjects();
  const next = upsertAddedProject(current, key);
  const same = next.length === current.length && next.every((entry, i) => entry === current[i]);
  if (same) return false;
  write(next);
  return true;
}

/** Drop one folder from the list. Returns true when the list changed. */
export function removeSidebarProjectRoot(cwd: string): boolean {
  const key = projectKey(cwd);
  if (!key) return false;
  const current = readSidebarAddedProjects();
  const next = current.filter((entry) => projectKey(entry) !== key);
  if (next.length === current.length) return false;
  write(next);
  return true;
}

/**
 * The project tree's groups plus one for every added root no session covers.
 * A root is covered when a listed group is that project or one of its worktree
 * checkouts (`filterAddedProjectRoots`), so a project with conversations keeps
 * its sessions-derived row and recency order and never appears twice. Added
 * groups carry no sessions and sort after the active ones — the first session
 * in the folder moves the project into the normal ordering on the next refresh.
 */
export function withSidebarAddedGroups(
  groups: readonly ProjectGroup[],
  added: readonly string[],
): ProjectGroup[] {
  const listed = groups.map((group) => group.projectRoot);
  const keys = new Set(listed.map((root) => projectKey(root)));
  const extra = filterAddedProjectRoots(added, listed).filter((root) => !keys.has(projectKey(root)));
  if (extra.length === 0) return [...groups];
  const extraGroups: ProjectGroup[] = extra.map((root) => ({
    projectRoot: root,
    displayName: basenameOf(root),
    sessions: [],
    latestModified: "",
    unreadIds: new Set<string>(),
    runningIds: new Set<string>(),
    branches: [],
  }));
  return [...groups, ...extraGroups];
}

export function useSidebarAddedProjects(): readonly string[] {
  return useSyncExternalStore(subscribe, readSidebarAddedProjects, () => EMPTY);
}
