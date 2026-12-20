export type GitRefType = "local" | "remote" | "tag" | "detached";

export interface GitRefIdentity {
  type: GitRefType;
  name: string;
  fullRef: string;
}

/** Storage for the branch dashboard's per-repo state. Branchshift plugged VS
 *  Code's `Memento` in here; pi-desk plugs a JSON file (lib/git/dashboard-store). */
export interface BranchDashboardMemento {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Promise<void>;
}

export type SingleClickAction = "filter" | "navigate";

export interface BranchDashboardPreferences {
  showTags: boolean;
  singleClickAction: SingleClickAction;
}

interface StoredBranchDashboardState extends BranchDashboardPreferences {
  favoriteOverrides: Record<string, Record<string, boolean>>;
}

const STATE_KEY = "branchshift.branchDashboard.v1";

/** The ref kinds a favourite key can name. */
const REF_TYPES: readonly GitRefType[] = ["local", "remote", "tag", "detached"];

const DEFAULT_PREFERENCES: BranchDashboardPreferences = {
  showTags: true,
  singleClickAction: "filter",
};

const DEFAULT_FAVORITES: Readonly<Record<GitRefType, ReadonlySet<string>>> = {
  local: new Set(["main", "master"]),
  remote: new Set(["origin/main", "origin/master"]),
  tag: new Set(),
  detached: new Set(),
};

export class BranchDashboardStateStore {
  private writeChain: Promise<void> = Promise.resolve();
  private readonly state: BranchDashboardMemento;

  constructor(state: BranchDashboardMemento) {
    this.state = state;
  }

  isFavorite(repoId: string, type: GitRefType, name: string): boolean {
    const overrides = this.read().favoriteOverrides[repoId];
    const key = favoriteKey(type, name);
    if (overrides && Object.hasOwn(overrides, key)) {
      return overrides[key];
    }
    return DEFAULT_FAVORITES[type].has(name);
  }

  async setFavorite(
    repoId: string,
    type: GitRefType,
    name: string,
    favorite: boolean,
  ): Promise<boolean> {
    await this.enqueueWrite((current) => ({
      ...current,
      favoriteOverrides: {
        ...current.favoriteOverrides,
        [repoId]: {
          ...current.favoriteOverrides[repoId],
          [favoriteKey(type, name)]: favorite,
        },
      },
    }));
    return favorite;
  }

  /** Every ref this repository marks favourite, by kind. Defaults apply: a
   *  repository that never touched the star still shows `main` and `master`.
   *
   *  The stored keys are parsed with `splitFavoriteKey`, the same function that
   *  builds them. A reader that guesses its own separator matches nothing, and
   *  because a miss is indistinguishable from "no overrides yet", the panel
   *  silently shows only the built-in defaults: the star's menu row stays
   *  `Mark as favourite`, pressing it writes a record the read path cannot see,
   *  and the press appears to do nothing (`isFavorite` reads the key whole, so
   *  the menu's own check and the panel's star disagree). */
  favoritesFor(repoId: string): Record<GitRefType, string[]> {
    const overrides = this.read().favoriteOverrides[repoId] ?? {};
    const out = {} as Record<GitRefType, string[]>;
    for (const type of REF_TYPES) out[type] = [...DEFAULT_FAVORITES[type]];
    for (const [key, value] of Object.entries(overrides)) {
      const ref = splitFavoriteKey(key);
      if (!ref) continue;
      const names = out[ref.type];
      const at = names.indexOf(ref.name);
      if (value) {
        if (at === -1) names.push(ref.name);
      } else if (at !== -1) {
        names.splice(at, 1);
      }
    }
    return out;
  }

  getPreferences(): BranchDashboardPreferences {
    const { showTags, singleClickAction } = this.read();
    return { showTags, singleClickAction };
  }

  async updatePreferences(
    patch: Partial<BranchDashboardPreferences>,
  ): Promise<BranchDashboardPreferences> {
    await this.enqueueWrite((current) => ({
      ...current,
      ...patch,
    }));
    return this.getPreferences();
  }

  private read(): StoredBranchDashboardState {
    const stored = this.state.get<Partial<StoredBranchDashboardState>>(
      STATE_KEY,
      {},
    );
    return {
      favoriteOverrides: stored.favoriteOverrides ?? {},
      showTags: stored.showTags ?? DEFAULT_PREFERENCES.showTags,
      singleClickAction:
        stored.singleClickAction ?? DEFAULT_PREFERENCES.singleClickAction,
    };
  }

  private enqueueWrite(
    update: (current: StoredBranchDashboardState) => StoredBranchDashboardState,
  ): Promise<void> {
    const run = this.writeChain.then(async () => {
      await this.state.update(STATE_KEY, update(this.read()));
    });
    this.writeChain = run.catch(() => {});
    return run;
  }
}

/** A branch name is arbitrary text — slashes, dots, colons, unicode — so the
 *  separator inside a stored key is a NUL, and writer and reader share this one
 *  definition rather than each spelling out a prefix. */
const FAVORITE_KEY_SEPARATOR = "\u0000";

function favoriteKey(type: GitRefType, name: string): string {
  return `${type}${FAVORITE_KEY_SEPARATOR}${name}`;
}

/** The inverse of `favoriteKey`, for the whole key (a name with a NUL in it,
 *  which git cannot make, splits at the first separator). Returns null for a
 *  key this version never wrote, so a reader cannot invent a favourite. */
function splitFavoriteKey(key: string): { type: GitRefType; name: string } | null {
  const at = key.indexOf(FAVORITE_KEY_SEPARATOR);
  if (at <= 0) return null;
  const type = key.slice(0, at);
  if (!REF_TYPES.includes(type as GitRefType)) return null;
  return { type: type as GitRefType, name: key.slice(at + FAVORITE_KEY_SEPARATOR.length) };
}
