import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * Resolve this machine's Tailscale MagicDNS hostname into
 * PI_WEB_TAILSCALE_HOSTNAME so next.config.ts can add it to
 * allowedDevOrigins. Next 16 blocks cross-origin dev resources (HMR,
 * /_next/*) by default, so without this a LAN-bound dev server
 * (0.0.0.0, e.g. `npm run dev:lan`) is unreachable from a
 * `<host>.ts.net` URL even though the page itself loads.
 *
 * Tailscale is optional: a missing, stopped, or failing client must
 * never prevent local development, and a stale inherited value is
 * dropped rather than trusted. Only call this for dev servers;
 * allowedDevOrigins has no effect in production.
 */
export async function applyTailscaleDevHostname(env, resolveHostname) {
  try {
    const hostname = resolveHostname ? await resolveHostname() : await resolveFromStatus();
    if (hostname) env.PI_WEB_TAILSCALE_HOSTNAME = hostname;
    else delete env.PI_WEB_TAILSCALE_HOSTNAME;
  } catch {
    delete env.PI_WEB_TAILSCALE_HOSTNAME;
  }
}

async function resolveFromStatus() {
  const { createJiti } = require("jiti");
  const { resolveTailscaleDevHostname } = await createJiti(import.meta.url, {
    interopDefault: true,
    moduleCache: false,
  }).import("../lib/tailscale-dev-origin.ts");
  return resolveTailscaleDevHostname();
}
