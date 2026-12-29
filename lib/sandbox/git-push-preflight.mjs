// The host-side fast-forward gate for a brokered `git push`.
//
// The host-created `pre-push` hook is not the enforcement point for a plain
// non-fast-forward push: Git starts the hook with an EMPTY stdin for exactly
// that update (measured on Git 2.54 / Apple Git-157 — a create, a
// fast-forward, and a *forced* update each feed the hook a ref line; a
// non-forced non-fast-forward feeds none), and the shapes that do feed it
// (`--force`, `+refspec`, `--delete`) never reach it because the argv policy
// refuses them first. The push therefore reached the remote and only the
// remote refused it.
//
// So the broker resolves the push before Git starts and applies the hook's own
// rule to every ref argv names. Anything it cannot resolve — a multi-ref mode,
// a branchmap, `--repo`, an unreachable remote, a detached HEAD with no refspec
// — is left to Git and the remote: this gate blocks on evidence, never on a
// guess.
import { describePushUpdates } from "./git-command-policy.mjs";

const ZERO_OID = "0000000000000000000000000000000000000000";
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REFS_HEADS = "refs/heads/";
// These strings reach the broker's own Git argv. A remote name and a ref name
// are worker text, so they are checked before one of them becomes an option:
// measured on Git 2.54, `git ls-remote --upload-pack=/tmp/evil <repo>` runs that
// path as the remote's upload-pack, and `git ls-remote -- <repo> <ref>` answers
// with no output at all (a ref the gate would read as a creation). The narrow
// alphabet only skips the gate for a name it cannot pass safely; it never
// widens what the push itself may do.
const REMOTE_NAME = /^(?!-)[^\s\0]{1,200}$/;
const REF_NAME = /^refs\/(?!-)[A-Za-z0-9._\/+-]+$/;
// A rev keeps Git's own syntax (`HEAD^`, `main~2`); only a leading option
// marker, whitespace and NUL are refused.
const REV_NAME = /^(?!-)[^\s\0]{1,400}$/;

function blocked(message) { return "pi-desk Git policy: " + message; }

/**
 * @param args full Git argv of the requested command, as the session sent it
 * @param runGit host-side Git runner: returns (synchronously or as a
 *   promise) stdout text and rejects on a non-zero exit with
 *   `error.status` set to Git's exit code
 * @returns the policy sentence to report, or null when the push may run
 */
export async function pushPreflightBlockMessage(args, { runGit }) {
  let plan;
  try { plan = describePushUpdates(args); } catch { return null; }
  if (!plan) return null;
  if (typeof plan.remote !== "string" || !REMOTE_NAME.test(plan.remote)) return null;
  const git = async (argv) => {
    try {
      const out = await runGit(argv);
      return { ok: true, out: typeof out === "string" ? out : String(out ?? "") };
    } catch (error) {
      // Node child-process wrappers and injected runners do not all preserve
      // the exit status with the same numeric type. Normalize it here so an
      // ordinary Git exit 1 (non-fast-forward) cannot be mistaken for an
      // inconclusive preflight and allowed through to the remote.
      const rawStatus = error?.status ?? error?.exitCode ?? error?.code;
      const status = typeof rawStatus === "number"
        ? rawStatus
        : typeof rawStatus === "string" && /^[0-9]+$/.test(rawStatus)
          ? Number(rawStatus)
          : null;
      return { ok: false, status: Number.isInteger(status) ? status : null };
    }
  };
  let currentBranch;
  const resolveBranch = async () => {
    if (currentBranch === undefined) {
      const read = await git(["symbolic-ref", "--short", "-q", "HEAD"]);
      currentBranch = read.ok ? read.out.trim() : "";
    }
    return currentBranch;
  };
  for (const update of plan.updates) {
    const branch = update.local === null ? await resolveBranch() : null;
    // A detached HEAD with no refspec has no branch to name; Git reports it.
    if (update.local === null && !branch) return null;
    const localRev = update.local === null ? branch : update.local;
    let remoteRef = update.remoteRef;
    if (!remoteRef) {
      const name = update.local && update.local.startsWith(REFS_HEADS)
        ? update.local.slice(REFS_HEADS.length)
        : (update.local && update.local !== "HEAD" ? update.local : branch);
      if (!name || !REV_NAME.test(name)) return null;
      let target = name;
      if (update.local === null) {
        // A plain `git push` follows this branch's upstream, which can name a
        // different branch, and `simple` refuses a mismatched remote.
        const upstream = await git(["rev-parse", "--symbolic-full-name", `${name}@{upstream}`]);
        if (upstream.ok) {
          const text = upstream.out.trim();
          const slash = text.indexOf("/");
          if (slash < 1) return null;
          if (text.slice(0, slash) !== plan.remote) return null;
          target = text.slice(slash + 1);
        }
      }
      remoteRef = REFS_HEADS + target;
    } else if (!remoteRef.startsWith("refs/")) {
      remoteRef = REFS_HEADS + remoteRef;
    }
    if (!REF_NAME.test(remoteRef) || !REV_NAME.test(localRev)) return null;

    const localRead = await git(["rev-parse", "--verify", "--quiet", `${localRev}^{commit}`]);
    if (!localRead.ok) return null;
    const localSha = localRead.out.trim();
    if (!OID.test(localSha)) return null;

    const remoteRead = await git(["ls-remote", plan.remote, remoteRef]);
    // Unreachable remote, credentials, transport refusal: Git's own answer.
    if (!remoteRead.ok) return null;
    const match = remoteRead.out.split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.split(/\s+/)[1] === remoteRef);
    const remoteSha = match ? match.split(/\s+/)[0] : "";
    // The ref is absent on the remote: a creation, which the hook allows too.
    if (!remoteSha || remoteSha === ZERO_OID) continue;
    if (remoteRef.startsWith("refs/tags/")) return blocked("replacing an existing tag is blocked");
    if (!remoteRef.startsWith(REFS_HEADS)) return blocked("only branches and tags may be pushed");
    if (!OID.test(remoteSha)) return null;

    const ancestor = await git(["merge-base", "--is-ancestor", remoteSha, localSha]);
    if (ancestor.ok) continue;
    // 1 = the remote tip is not an ancestor of the pushed commit.
    // 128 = the remote tip is no object this repository has, which is the same
    // non-fast-forward the remote is about to refuse. A signal or a timeout is
    // a missing answer, not a fact, so it does not block.
    if (ancestor.status === 1 || ancestor.status === 128) return blocked("non-fast-forward updates are blocked");
    return null;
  }
  return null;
}
