import { NextResponse } from "next/server";
import { existsSync } from "fs";
import {
  addWorktree,
  findCurrentWorktreePath,
  listLocalBranches,
  listRemoteBranches,
  listWorktrees,
  partitionBranchList,
  pruneWorktrees,
  removeWorktree,
  resolveProject,
  switchBranch,
  trashRemovedWorktreeFolder,
  WorktreeBranchInUseError,
  worktreeRemovalRequiresForce,
} from "@/lib/worktree";
import { allowFileRoot, isCwdAllowed } from "@/lib/file-access";
import { projectIdentityKey } from "@/lib/project-identity";
import { errorMessage } from "@/lib/errors";

/** Same gate as /api/files: only session cwds / project roots / explicitly
 *  allowed dirs may be inspected or mutated through this endpoint. */
async function checkCwdAllowed(cwd: string): Promise<NextResponse | null> {
  return (await isCwdAllowed(cwd)) ? null : NextResponse.json({ error: "Access denied" }, { status: 403 });
}

// GET /api/worktrees?cwd=  →  { projectRoot, projectKey, isGit, isTopLevel, currentWorktreePath, worktrees, branch }
//   `branch` is the cwd's current branch (null for non-git / detached HEAD), read from
//   the same resolveProject() call, so the conversation header gets it for free.
//   &branches=1 additionally returns { branches (local), remoteBranches (remote-only) }
export async function GET(req: Request) {
  try {
    const cwd = new URL(req.url).searchParams.get("cwd");
    if (!cwd) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(cwd);
    if (denied) return denied;

    const project = await resolveProject(cwd);
    let worktrees: Awaited<ReturnType<typeof listWorktrees>> = [];
    let currentWorktreePath: string | null = null;
    let isGit = true;
    // The folder to ask git. A removed worktree's cwd has no checkout to ask, whether
    // it is gone or left standing as a husk (`project.removed`), and the repo it
    // branched from is the project the sidebar groups its sessions under.
    const gitBase = project.removed || !existsSync(cwd) ? project.projectRoot : cwd;
    try {
      // For a removed-worktree cwd (session of a deleted worktree), fall back
      // to the inferred project root so the switcher still shows the project.
      worktrees = await listWorktrees(gitBase);
      currentWorktreePath = findCurrentWorktreePath(worktrees, cwd);
    } catch {
      isGit = false;
    }
    // Every listed path is a git-verified worktree of this project; allow the
    // file explorer to browse them even before they have any session (the
    // in-memory allowlist from addWorktree does not survive server restarts).
    for (const w of worktrees) allowFileRoot(w.path);

    const includeBranches = new URL(req.url).searchParams.get("branches") === "1";
    let branches: string[] = [];
    let remoteBranches: string[] = [];
    if (includeBranches && isGit) {
      try {
        const [local, remote] = await Promise.all([listLocalBranches(gitBase), listRemoteBranches(gitBase)]);
        ({ local: branches, remoteOnly: remoteBranches } = partitionBranchList(local, remote));
      } catch {
        branches = [];
        remoteBranches = [];
      }
    }

    return NextResponse.json({
      projectRoot: project.projectRoot,
      projectKey: projectIdentityKey(project.projectRoot),
      isGit,
      isTopLevel: project.isTopLevel,
      currentWorktreePath,
      worktrees,
      branch: project.branch,
      ...(includeBranches ? { branches, remoteBranches } : {}),
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// POST /api/worktrees  body: { cwd, branch, baseBranch? }  →  { path, branch }
//   `baseBranch` names the branch a *new* branch starts from (a worktree made
//   from another branch in the picker); the caller's checkout is left alone.
//   409 { code: "branch_in_use", branch, worktreePath } when another worktree has the branch,
//   code "branch_worktree_missing" when that worktree's folder is gone (git worktree prune clears it)
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; branch?: string; baseBranch?: string };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.branch || typeof body.branch !== "string") {
      return NextResponse.json({ error: "branch is required" }, { status: 400 });
    }
    if (body.baseBranch !== undefined && typeof body.baseBranch !== "string") {
      return NextResponse.json({ error: "baseBranch must be a string" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    if (!existsSync(body.cwd)) {
      return NextResponse.json({ error: `Directory does not exist: ${body.cwd}` }, { status: 400 });
    }

    const result = await addWorktree(body.cwd, body.branch, body.baseBranch);
    return NextResponse.json(result);
  } catch (error) {
    const message = errorMessage(error);
    if (error instanceof WorktreeBranchInUseError) {
      return NextResponse.json(
        {
          error: message,
          code: error.missing ? "branch_worktree_missing" : "branch_in_use",
          branch: error.branch,
          worktreePath: error.worktreePath,
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

// PUT /api/worktrees  body: { cwd, branch }  →  { branch }
// Checks out the branch in the cwd's own checkout (local branch, or a new
// tracking branch when the name only exists on one remote).
export async function PUT(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; branch?: string };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.branch || typeof body.branch !== "string") {
      return NextResponse.json({ error: "branch is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    if (!existsSync(body.cwd)) {
      return NextResponse.json({ error: `Directory does not exist: ${body.cwd}` }, { status: 400 });
    }

    const result = await switchBranch(body.cwd, body.branch);
    return NextResponse.json(result);
  } catch (error) {
    const message = errorMessage(error);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

// DELETE /api/worktrees  body: { cwd, path, force? }
export async function DELETE(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; path?: string; force?: boolean };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.path || typeof body.path !== "string") {
      return NextResponse.json({ error: "path is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;

    await removeWorktree(body.cwd, body.path, body.force === true);
    // git deletes the folder it removes, and for a checkout holding bulk a running
    // dev server has open it deregisters the worktree first and cannot delete the
    // folder ("Directory not empty"). The folder is the removal the user asked for,
    // so what is left goes to the system Trash — never erased, and a folder the
    // system will not take is reported, not retried.
    const trash = await trashRemovedWorktreeFolder(body.path);
    // The last half of the removal: git's record of the checkout is pruned, so the next
    // read of the branch picker, the Worktrees list and the sidebar's groups agrees with
    // the disk. A prune that fails is reported and never undoes the removal.
    let pruned = true;
    let pruneError: string | null = null;
    try {
      await pruneWorktrees(body.cwd);
    } catch (error) {
      pruned = false;
      pruneError = errorMessage(error);
    }
    return NextResponse.json({
      success: true,
      trashed: trash.moved,
      trashTarget: trash.target,
      trashError: trash.error,
      pruned,
      pruneError,
    });
  } catch (error) {
    const message = errorMessage(error);
    // Git refuses some worktree removals without --force, including worktrees
    // with submodule state. Surface that so the UI can offer confirmation.
    const dirty = worktreeRemovalRequiresForce(message);
    return NextResponse.json({ error: message, dirty }, { status: dirty ? 409 : 400 });
  }
}
