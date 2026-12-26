// Ported from Branchshift's src/test/git/branchDashboardState.test.ts: the suites that already
// cover this backend. mocha's global describe/it become node:test imports.
import { describe, it } from "node:test";
import * as assert from "node:assert";
import { BranchDashboardStateStore } from "../../git/branch-dashboard-state.ts";

class MemoryState {
  private readonly values = new Map<string, unknown>();

  get<T>(key: string, defaultValue: T): T {
    return (this.values.get(key) as T | undefined) ?? defaultValue;
  }

  async update(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
}

describe("BranchDashboardStateStore", () => {
  it("uses JetBrains-compatible default favorites without favoriting tags", () => {
    const store = new BranchDashboardStateStore(new MemoryState());

    assert.strictEqual(store.isFavorite("repo-a", "local", "main"), true);
    assert.strictEqual(store.isFavorite("repo-a", "local", "master"), true);
    assert.strictEqual(
      store.isFavorite("repo-a", "remote", "origin/main"),
      true,
    );
    assert.strictEqual(
      store.isFavorite("repo-a", "remote", "origin/master"),
      true,
    );
    assert.strictEqual(store.isFavorite("repo-a", "local", "feature/a"), false);
    assert.strictEqual(store.isFavorite("repo-a", "tag", "main"), false);
  });

  it("persists explicit favorite overrides without crossing repo or ref type", async () => {
    const state = new MemoryState();
    const store = new BranchDashboardStateStore(state);

    await store.setFavorite("repo-a", "local", "main", false);
    await store.setFavorite("repo-a", "tag", "main", true);
    await store.setFavorite("repo-a", "remote", "upstream/main", true);

    const restored = new BranchDashboardStateStore(state);
    assert.strictEqual(restored.isFavorite("repo-a", "local", "main"), false);
    assert.strictEqual(restored.isFavorite("repo-a", "tag", "main"), true);
    assert.strictEqual(
      restored.isFavorite("repo-a", "remote", "upstream/main"),
      true,
    );
    assert.strictEqual(restored.isFavorite("repo-b", "local", "main"), true);
    assert.strictEqual(restored.isFavorite("repo-b", "tag", "main"), false);
  });

  /** The panel's star is drawn from `favoritesFor`, not from `isFavorite`, so a read
   *  path that disagrees with the write key is a press that does nothing: the menu row
   *  keeps saying `Mark as favourite` and no star appears. The names are the awkward
   *  ones — slashes, dots, and a name equal to a default favourite of another kind. */
  it("answers the panel's favorite list with the stored overrides", async () => {
    const state = new MemoryState();
    const store = new BranchDashboardStateStore(state);

    await store.setFavorite("repo-a", "local", "test-merge/test-merge-pi-desk-main", true);
    await store.setFavorite("repo-a", "local", "feature/dot.name", true);
    await store.setFavorite("repo-a", "local", "main", false);
    await store.setFavorite("repo-a", "remote", "origin/release", true);
    await store.setFavorite("repo-a", "tag", "v1.0.0", true);

    const favorites = new BranchDashboardStateStore(state).favoritesFor("repo-a");

    assert.deepStrictEqual(favorites.local, ["master", "test-merge/test-merge-pi-desk-main", "feature/dot.name"]);
    assert.deepStrictEqual(favorites.remote, ["origin/main", "origin/master", "origin/release"]);
    assert.deepStrictEqual(favorites.tag, ["v1.0.0"]);
    assert.deepStrictEqual(favorites.detached, []);
    // The panel's own read of the same ref agrees with the list it renders.
    for (const type of ["local", "remote", "tag"] as const) {
      for (const name of favorites[type]) {
        assert.strictEqual(store.isFavorite("repo-a", type, name), true, `${type}:${name}`);
      }
    }
    assert.strictEqual(store.isFavorite("repo-a", "local", "main"), false);
  });

  it("ignores a favorite key this version never wrote", async () => {
    const state = new MemoryState();
    await state.update("branchshift.branchDashboard.v1", {
      favoriteOverrides: {
        "repo-a": { "local:invented": true, "noseparator": true, "remote": true, "weird:x": true },
      },
    });

    const favorites = new BranchDashboardStateStore(state).favoritesFor("repo-a");

    assert.deepStrictEqual(favorites.local, ["main", "master"]);
    assert.deepStrictEqual(favorites.remote, ["origin/main", "origin/master"]);
    assert.deepStrictEqual(favorites.tag, []);
  });

  it("persists workspace-level tag visibility and single-click behavior", async () => {
    const state = new MemoryState();
    const store = new BranchDashboardStateStore(state);

    assert.deepStrictEqual(store.getPreferences(), {
      showTags: true,
      singleClickAction: "filter",
    });

    await store.updatePreferences({
      showTags: false,
      singleClickAction: "navigate",
    });

    assert.deepStrictEqual(
      new BranchDashboardStateStore(state).getPreferences(),
      {
        showTags: false,
        singleClickAction: "navigate",
      },
    );
  });
});
