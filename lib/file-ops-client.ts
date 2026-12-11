import { directoryCache } from "./file-listing-cache";
import { encodeFilePathForApi } from "./file-paths";

/**
 * The browser's half of one file operation: `POST /api/files/<path>?type=fsop`,
 * whose server-side rules live in `lib/file-ops.ts`.
 *
 * Two surfaces run these operations on one file — the file list's row menu
 * (`components/FileExplorer.tsx`) and the panel's file-tab menu
 * (`components/AppShell.tsx`), which offer the same Rename and Delete rows
 * (`lib/file-action-items.ts`) — so the request shape and the refusal's message
 * are here once. It also invalidates the directory cache on every success:
 * every operation moves what the tree lists, and a caller that forgets that is
 * a tree still showing a file the disk gave up.
 */
export interface FileOperationResponse {
  /** The path the operation produced — a rename's new path, a create's full path. */
  path?: string;
  kind?: string;
  /** The Trash name a delete moved the file to, where the server reports one. */
  trash?: string;
}

export async function requestFileOperation(
  target: string,
  body: Record<string, unknown>,
): Promise<FileOperationResponse> {
  const response = await fetch(`/api/files/${encodeFilePathForApi(target)}?type=fsop`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null) as FileOperationResponse & { code?: string; error?: string } | null;
  if (!response.ok) {
    // The route names a refusal (`FileOperationFailureCode`), so the row can say
    // what stopped it — "protected", "exists", "outside the roots" — not just "500".
    throw new Error(String(payload?.code ?? payload?.error ?? response.statusText));
  }
  directoryCache.invalidate(target);
  directoryCache.invalidateTree(target);
  return payload ?? {};
}
