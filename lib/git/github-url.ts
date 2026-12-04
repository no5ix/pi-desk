/**
 * The GitHub web page a file of this checkout lives on.
 *
 * The app speaks git through argv (`lib/git/git-service.ts`) and never through the
 * network, and a blame page is a web page: the only thing this module decides is the
 * URL shape, from the three facts a checkout can report about itself — the remote's
 * URL, the ref that remote knows this work under, and the file's path inside the
 * repository.
 *
 * The ref is the part that cannot be guessed. A local branch name is not necessarily
 * a name the remote has: `test-merge/test-merge-pi-desk-main` checked out of a
 * checkout that tracks `origin/pi-desk-main` has no page at
 * `/blame/test-merge%2Ftest-merge-pi-desk-main/…`, because that branch was never
 * pushed. So the caller hands in the **upstream** branch name when the branch tracks
 * one, the local branch name when it does not, and HEAD's commit object id when the
 * work is detached — every one of them a ref GitHub can answer for.
 */

/** A repository as a web page addresses it: `https://<host>/<owner>/<repo>`. */
export interface GitHubRepository {
  /** Lower-cased host that serves the page, e.g. `github.com`. */
  host: string;
  /** `owner/repo`, the two path segments GitHub serves the repository at. */
  repository: string;
}

/** One file's blame page, plus the facts it was built from, for the caller's own words. */
export interface GitHubBlameTarget {
  /** The page to open, or null when this checkout has no GitHub page to open. */
  url: string | null;
  /** The ref the page is taken at (branch name or commit id), when one was resolved. */
  ref: string | null;
  /** `owner/repo`, when the remote named one. */
  repository: string | null;
  /** The remote the URL was read from, when one answered. */
  remote: string | null;
}

/**
 * Hosts whose blame page is not at GitHub's `/blame/<ref>/<path>`.
 *
 * GitLab puts a blame page under `/-/blame/`, Gitea under `/src/commit/`, Bitbucket
 * under `/blame/<ref>/`. Building GitHub's shape for them would open a 404 that looks
 * like the app's bug, so a remote on these hosts answers "no GitHub page".
 */
const NOT_GITHUB_HOSTS = new Set([
  "gitlab.com",
  "gitea.com",
  "gitee.com",
  "bitbucket.org",
  "dev.azure.com",
  "ssh.dev.azure.com",
  "visualstudio.com",
]);

/**
 * `owner/repo` and its host, from a git remote URL.
 *
 * The forms git itself prints are all in scope: scp-like (`git@github.com:owner/repo.git`,
 * the shape this repository's own remote uses), and the scheme forms `https://`,
 * `ssh://`, `git://` — with a userinfo and a port, both dropped. A local path remote
 * (`file:///srv/repo`, `/srv/repo`) names no web page and answers null.
 */
export function parseRepositoryRemote(remoteUrl: string): GitHubRepository | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  let host = "";
  let pathname = "";
  if (scheme) {
    let url: URL;
    try {
      // `URL` never throws for these inputs without a base, and a URL it does parse
      // with a credentials section is a remote someone embedded a token in: the host
      // and the path are all this reads, the credential is never carried forward.
      url = new URL(trimmed);
    } catch {
      return null;
    }
    host = url.hostname.toLowerCase();
    pathname = url.pathname;
  } else {
    // scp-like: `[user@]host:path`. A Windows drive path (`C:/x`) has no dot in its
    // first segment, and no git remote host is nameless, so the dot is the test.
    const match = /^(?:[^@/\s]+@)?([^:/\s]+\.[^:/\s]*):(.+)$/.exec(trimmed);
    if (!match) return null;
    host = match[1].toLowerCase();
    pathname = match[2];
  }

  if (!host || host === "localhost" || NOT_GITHUB_HOSTS.has(host)) return null;

  const segments = pathname
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split("/")
    .filter(Boolean);
  // GitHub serves a repository at exactly two segments. A deeper path is a nested
  // group (GitLab), a submodule under a project, or a path remote — not a GitHub page.
  if (segments.length !== 2) return null;
  const [owner, repository] = segments;
  if (!owner || !repository) return null;
  return { host, repository: `${owner}/${repository}` };
}

/** One URL path segment, with the characters that would move the path escaped. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment);
}

/**
 * `https://<host>/<owner>/<repo>/blame/<ref>/<path>`.
 *
 * A ref with slashes (`feature/foo`) is written as its own segments: GitHub resolves
 * the ref/path boundary itself, which is what the "Copy permalink" and every editor's
 * "Open on GitHub" produce. Returns null when a ref or a path is missing, so a caller
 * that has one fact and not the other reports that instead of opening a 404.
 */
export function githubBlameUrl(
  repository: GitHubRepository,
  ref: string,
  filePath: string,
): string | null {
  const refSegments = ref.split("/").filter((segment) => segment && segment !== ".");
  const fileSegments = filePath
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment && segment !== ".");
  if (refSegments.length === 0 || fileSegments.length === 0) return null;
  return `https://${repository.host}/${repository.repository}/blame/${refSegments.map(encodeSegment).join("/")}/${fileSegments.map(encodeSegment).join("/")}`;
}
