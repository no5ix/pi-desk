import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { resolveTailscaleDevHostname } = await createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
}).import("./tailscale-dev-origin.ts");

test("resolves and normalizes the active machine MagicDNS hostname", async () => {
  const hostname = await resolveTailscaleDevHostname(async () => ({
    state: "running",
    hostname: "MacB00k.tail1234.ts.net.",
    login: "user@example.com",
  }));
  assert.equal(hostname, "macb00k.tail1234.ts.net");
});

test("does not add a Tailscale origin when the client is missing or stopped", async () => {
  assert.equal(await resolveTailscaleDevHostname(async () => ({ state: "missing" })), null);
  assert.equal(await resolveTailscaleDevHostname(async () => ({ state: "stopped", backendState: "Stopped" })), null);
});

test("rejects non-MagicDNS hostnames", async () => {
  assert.equal(await resolveTailscaleDevHostname(async () => ({
    state: "running",
    hostname: "attacker.example.com",
    login: null,
  })), null);
});

test("treats status errors as optional Tailscale, not a startup failure", async () => {
  assert.equal(await resolveTailscaleDevHostname(async () => { throw new Error("CLI unavailable"); }), null);
});
