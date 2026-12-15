import { NextResponse } from "next/server";
import { isLocalRequest } from "@/lib/remote-access";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getRelayConnector, relayFilesDir } from "@/lib/relay/runtime";
import { readDevices, writeDevices } from "@/lib/relay/store";
import { removeSubscriptionsForRelayDevice } from "@/lib/web-push";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// DELETE /api/relay/devices/[id] - forget a paired phone, close its sessions, forget its pushes.
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return NextResponse.json({ error: "Phones are removed on this computer." }, { status: 403 });
  const forgetPushes = () => {
    // The pairing is the whole reason a relay subscription exists: revoking the phone deletes
    // its record, so the push store cannot accumulate rows for pairings that are gone.
    void removeSubscriptionsForRelayDevice(id).catch((error) => {
      console.warn("[pi-web] the revoked phone's push subscriptions are still in the store:", error instanceof Error ? error.message : error);
    });
  };
  const connector = getRelayConnector();
  if (connector) {
    if (!connector.revokeDevice(id)) return NextResponse.json({ error: "No such phone." }, { status: 404 });
    forgetPushes();
    return NextResponse.json({ ok: true });
  }
  // The relay is off: still forget the key, so the phone stays out when it comes back on.
  const devices = readDevices(relayFilesDir());
  const remaining = devices.filter((device) => device.id !== id);
  if (remaining.length === devices.length) return NextResponse.json({ error: "No such phone." }, { status: 404 });
  writeDevices(relayFilesDir(), remaining);
  forgetPushes();
  return NextResponse.json({ ok: true });
}
