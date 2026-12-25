import assert from "node:assert/strict";
import test from "node:test";

import { applyTailscaleDevHostname } from "./tailscale-dev-origin.mjs";

test("sets PI_WEB_TAILSCALE_HOSTNAME from the resolved MagicDNS hostname", async () => {
  const env = {};
  await applyTailscaleDevHostname(env, async () => "macb00kpr0m4.tail7795a5.ts.net");
  assert.equal(env.PI_WEB_TAILSCALE_HOSTNAME, "macb00kpr0m4.tail7795a5.ts.net");
});

test("drops a stale inherited hostname when Tailscale is not running", async () => {
  const env = { PI_WEB_TAILSCALE_HOSTNAME: "old-host.tail1234.ts.net" };
  await applyTailscaleDevHostname(env, async () => null);
  assert.equal("PI_WEB_TAILSCALE_HOSTNAME" in env, false);
});

test("drops the hostname and keeps starting when the resolver fails", async () => {
  const env = { PI_WEB_TAILSCALE_HOSTNAME: "old-host.tail1234.ts.net" };
  await applyTailscaleDevHostname(env, async () => { throw new Error("CLI unavailable"); });
  assert.equal("PI_WEB_TAILSCALE_HOSTNAME" in env, false);
});

test("the default resolver never throws and only yields a *.ts.net hostname", async () => {
  const env = {};
  await applyTailscaleDevHostname(env);
  const hostname = env.PI_WEB_TAILSCALE_HOSTNAME;
  assert.ok(hostname === undefined || /^[a-z0-9][a-z0-9.-]*\.ts\.net$/.test(hostname), String(hostname));
});
