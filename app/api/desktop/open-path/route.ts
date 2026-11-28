import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { allowFileRoot, isWindowsAbsolutePath } from "@/lib/file-access";
import { isDesktopApiRequestAllowed } from "@/lib/desktop-api-auth";
import { directoryPermissionMessage, isPermissionError } from "@/lib/directory-browser";
import { errorMessage } from "@/lib/errors";

export const runtime = "nodejs";

/**
 * POST /api/desktop/open-path  body: `{ path: string }`
 *
 * A path the desktop shell's **native open panel** handed back. The panel is the
 * only way to reach a folder that is not a project, so the answer has to come
 * with the file routes' permission: a picked **file** grants its own folder (the
 * tab reads the file, and its siblings are what a relative link needs), a picked
 * **folder** grants the folder, which is what the file list and a project
 * adoption need.
 *
 * The desktop token is the whole authorization, as in `/api/desktop/save`: the
 * path came from a dialog the user pressed, in the shell that owns this server,
 * and the route answers to nobody else. A folder macOS TCC refuses is reported
 * as the permission problem it is — the same sentence `/api/cwd/validate` uses —
 * and nothing is granted on a path the server cannot read.
 */
function resolveAbsolutePath(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const useWindows = isWindowsAbsolutePath(trimmed);
  const resolver = useWindows ? path.win32 : path;
  if (!resolver.isAbsolute(trimmed)) return null;
  return resolver.resolve(trimmed);
}

export async function POST(request: NextRequest) {
  if (!isDesktopApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Desktop authorization required" }, { status: 403 });
  }

  try {
    const body = await request.json().catch(() => null) as { path?: unknown } | null;
    if (typeof body?.path !== "string") {
      return NextResponse.json({ error: "path is required" }, { status: 400 });
    }
    const target = resolveAbsolutePath(body.path);
    if (!target) {
      return NextResponse.json({ error: "Path must be absolute" }, { status: 400 });
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch (error) {
      if (isPermissionError(error)) {
        return NextResponse.json({ error: directoryPermissionMessage(target) }, { status: 403 });
      }
      return NextResponse.json({ error: `Path does not exist: ${target}` }, { status: 400 });
    }

    if (stat.isDirectory()) {
      // `accessSync` only reads mode bits, so the probe is a real readdir: that
      // is what macOS TCC refuses for Desktop, Documents and Downloads.
      try {
        fs.readdirSync(target);
      } catch (error) {
        if (isPermissionError(error)) {
          return NextResponse.json({ error: directoryPermissionMessage(target) }, { status: 403 });
        }
        return NextResponse.json({ error: `Folder cannot be read: ${target}` }, { status: 400 });
      }
      allowFileRoot(target);
      return NextResponse.json({ ok: true, path: target, kind: "directory" as const });
    }

    if (!stat.isFile()) {
      return NextResponse.json({ error: "Only files and folders can be opened" }, { status: 400 });
    }

    try {
      const handle = fs.openSync(target, "r");
      fs.closeSync(handle);
    } catch (error) {
      if (isPermissionError(error)) {
        return NextResponse.json({ error: directoryPermissionMessage(target) }, { status: 403 });
      }
      return NextResponse.json({ error: `File cannot be read: ${target}` }, { status: 400 });
    }

    allowFileRoot(path.dirname(target));
    return NextResponse.json({ ok: true, path: target, kind: "file" as const });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
