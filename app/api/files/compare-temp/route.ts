import { NextRequest, NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { TEMP_COMPARE_DIR_NAME, writeTempCompareSnapshot } from "@/lib/temp-compare-store";

/**
 * `POST /api/files/compare-temp` — make one temp file (`Untitled-2`) comparable.
 *
 * A comparison is read as a pair of paths (`GET /api/files/compare`), and a temp file
 * is a buffer with no path, so the file panel's `Select for Compare` / `Compare with X`
 * rows had nothing to name on a temp tab. The press asks here: the buffer's bytes are
 * written into the app's own folder under the machine's temp root
 * (`lib/temp-compare-store.ts`, the app's `pi-web-compare` folder), and the answer is
 * the path the comparison reads.
 *
 * The route writes **only** inside that folder: the name is validated as a single file
 * name (no separators, no parent segments, no reserved characters), the size cap is the
 * comparison's own, and the folder's grant is taken for this run only. The editor's
 * write route is not the caller — it writes anywhere in the allow-list, and this press
 * has one folder to write in.
 */
export async function POST(request: NextRequest) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: { name?: unknown; content?: unknown } | null = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  if (typeof body?.name !== "string" || typeof body?.content !== "string") {
    return NextResponse.json(
      { error: "name and content must both be strings", code: "BAD_REQUEST" },
      { status: 400 },
    );
  }
  const result = writeTempCompareSnapshot(body.name, body.content);
  // The pair is disk state the reader just wrote, and the answer names it: a cached
  // snapshot path is a comparison of bytes the buffer no longer holds.
  const headers = { "Cache-Control": "no-store" };
  if (!result.ok) {
    const status = result.code === "TOO_LARGE" ? 413 : result.code === "BAD_NAME" ? 400 : 500;
    return NextResponse.json({ error: result.message, code: result.code }, { status, headers });
  }
  return NextResponse.json(
    { ok: true, path: result.path, folder: TEMP_COMPARE_DIR_NAME },
    { headers },
  );
}
