import { NextResponse } from "next/server";
import { existsSync } from "fs";
import { fetchRemote, listLocalBranches, listRemoteBranches, partitionBranchList, resolveProject } from "@/lib/worktree";
import { isCwdAllowed } from "@/lib/file-access";
import { errorMessage } from "@/lib/errors";

// POST /api/worktrees/fetch  body: { cwd }  →  { branches, remoteBranches }
// Runs `git fetch --prune` and returns the fresh branch lists so the switcher
// shows remote branches that were pushed since the last look.
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: string };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!(await isCwdAllowed(body.cwd))) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const project = await resolveProject(body.cwd);
    // Ask the repo a removed worktree branched from (gone, or a husk git does not
    // know): `git fetch` in a folder with no checkout is a git error, not news.
    const base = project.removed || !existsSync(body.cwd) ? project.projectRoot : body.cwd;
    await fetchRemote(base);

    const [local, remote] = await Promise.all([listLocalBranches(base), listRemoteBranches(base)]);
    const { local: branches, remoteOnly: remoteBranches } = partitionBranchList(local, remote);
    return NextResponse.json({ success: true, branches, remoteBranches });
  } catch (error) {
    const message = errorMessage(error);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
