import { NextResponse } from "next/server";
import { readSessionEntryContentById } from "@/lib/session-entry-read";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const blockIndexParam = new URL(req.url).searchParams.get("blockIndex");
  const blockIndex = blockIndexParam === null ? Number.NaN : Number(blockIndexParam);
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) {
    return NextResponse.json({ error: "Valid blockIndex is required" }, { status: 400 });
  }

  try {
    const read = await readSessionEntryContentById(id, entryId, blockIndex, "thinking");
    if (!read) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    if (read.role !== "assistant") {
      return NextResponse.json({ error: "Assistant message not found" }, { status: 404 });
    }
    if (typeof read.content !== "string") {
      return NextResponse.json({ error: "Thinking block not found" }, { status: 404 });
    }
    return NextResponse.json({ thinking: read.content });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
