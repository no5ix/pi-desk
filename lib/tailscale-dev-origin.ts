import { readTailscaleStatus } from "./tailscale-status";

/**
 * Resolve the current machine's MagicDNS name for Next.js development origins.
 * A missing or logged-out Tailscale client is normal for local-only development.
 */
export async function resolveTailscaleDevHostname(
  readStatus: typeof readTailscaleStatus = readTailscaleStatus,
): Promise<string | null> {
  try {
    const status = await readStatus();
    if (status.state !== "running") return null;
    const hostname = status.hostname.trim().replace(/\.$/, "").toLowerCase();
    return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.ts\.net$/.test(hostname)
      ? hostname
      : null;
  } catch {
    // Tailscale is optional; a CLI failure must never prevent local development.
    return null;
  }
}
