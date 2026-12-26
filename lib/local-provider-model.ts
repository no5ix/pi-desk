/**
 * Whether a model is served by a model server on this machine or this network, rather than a hosted
 * API.
 *
 * The supervisor's evaluator escalation limit is a budget of evaluator round-trips. It is tuned for
 * hosted round-trips: a local server answering a 100k-token transcript takes minutes for one request
 * (measured on this machine: 15m26s and 26m for a single evaluator inspection of a 3.9 MB worker
 * transcript), so a fixed budget is spent by the clock, not by the number of real judgements, and it
 * silences the supervisor on exactly the machines whose workers need it most — the local-model
 * machine where a run sits for hours in one request.
 *
 * The test is the endpoint, not the provider's brand: a provider whose endpoint is loopback or a
 * private/Tailscale address is a model server the operator runs, and a self-named provider pointing
 * at a hosted address is remote. No endpoint at all (a built-in cloud provider) is remote.
 */

/** The fields the test needs, in the shape `Model` provides them (all optional: a chat-only session
 *  with no model resolved answers "not local", which keeps the limit on). */
export interface ModelEndpointFacts {
  provider?: string | null;
  baseUrl?: string | null;
}

/**
 * Providers that serve models from a server on the operator's own machine and ship a loopback
 * endpoint by default. Consulted only when the model carries no endpoint at all, so a provider
 * pointed at a hosted URL is never excused by its name.
 */
const LOCAL_SERVER_PROVIDERS: ReadonlySet<string> = new Set([
  "ollama",
  "ollama-local",
  "lmstudio",
  "lm-studio",
  "llama.cpp",
  "llama-cpp",
  "llamacpp",
  "vllm",
  "localai",
  "local-ai",
  "omlx",
  "mlx",
  "mlx-lm",
]);

/** The hostname of a base URL, without IPv6 brackets; null when the URL is missing or unparseable. */
export function hostOfBaseUrl(baseUrl: string | null | undefined): string | null {
  const raw = typeof baseUrl === "string" ? baseUrl.trim() : "";
  if (!raw) return null;
  const parseHost = (value: string) => new URL(value).hostname;
  let host = "";
  try {
    host = parseHost(raw);
  } catch {
    host = "";
  }
  if (!host) {
    // A host typed without its scheme (`localhost:8000`): URL reads `localhost:` as the scheme and
    // answers an empty hostname, so retry with a scheme. A genuinely unparseable value stays null.
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    try { host = parseHost(withScheme); } catch { return null; }
  }
  host = stripBrackets(host.trim().toLowerCase());
  return host.length > 0 ? host : null;
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** This machine: loopback by name or address, including the IPv6 form and the IPv4-mapped form. */
export function isLoopbackHost(host: string): boolean {
  const name = stripBrackets(host.toLowerCase());
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  if (name === "::1" || name === "0:0:0:0:0:0:0:1") return true;
  // The IPv4-mapped form: the URL parser normalizes `[::ffff:127.0.0.1]` to `::ffff:7f00:1`, so both
  // the dotted-quad tail and the two hex octets are answered.
  if (name.startsWith("::ffff:")) {
    const tail = name.slice("::ffff:".length);
    if (isLoopbackHost(tail)) return true;
    const octets = tail.split(":").map((part) => /^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : Number.NaN);
    return octets.length === 2 && octets.every((part) => Number.isInteger(part))
      && (((octets[0] ?? 0) >> 8) & 255) === 127;
  }
  if (name.startsWith("127.")) {
    const parts = name.split(".");
    return parts.length === 4 && parts.every((part) => /^\d+$/.test(part))
      && parts.slice(1).every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  return false;
}

/**
 * The operator's own network: RFC1918, link-local, the Tailscale CGNAT range the app itself is served
 * over (`macb00kpr0m4.tail*.ts.net` resolves into 100.64.0.0/10), and mDNS `.local` names. These are
 * servers the operator runs, so they get the local rule; a routable public address does not.
 */
export function isPrivateHost(host: string): boolean {
  const name = stripBrackets(host.toLowerCase());
  if (name.endsWith(".local") || name.endsWith(".ts.net") || name.endsWith(".tailnet.ts.net")) return true;
  const octets = name.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Whether the supervisor's evaluator escalation limit applies to this model: `false` for a model
 * served by a model server the operator runs (loopback, private/Tailscale, or a known local server
 * with no endpoint recorded), `true` for a hosted API.
 */
export function isLocalProviderModel(model: ModelEndpointFacts | null | undefined): boolean {
  if (!model) return false;
  const host = hostOfBaseUrl(model.baseUrl);
  if (host) return isLoopbackHost(host) || isPrivateHost(host);
  const provider = typeof model.provider === "string" ? model.provider.trim().toLowerCase() : "";
  return provider.length > 0 && LOCAL_SERVER_PROVIDERS.has(provider);
}
