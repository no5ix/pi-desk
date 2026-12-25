import assert from "node:assert/strict";
import test from "node:test";

import { hostOfBaseUrl, isLocalProviderModel, isLoopbackHost, isPrivateHost } from "./local-provider-model.ts";

// The supervisor's evaluator escalation budget is tuned for hosted round-trips (seconds each). On a model
// server the operator runs, one evaluator inspection of a large transcript measures minutes (15m26s and
// 26m measured on this machine's splash/omlx providers, both loopback), so the budget must not apply
// there. The test is the endpoint, so this file pins which endpoints count as "the operator's own server".

test("a model served on this machine is local", () => {
  for (const model of [
    { provider: "splash", baseUrl: "http://localhost:8001/v1" },
    { provider: "omlx", baseUrl: "http://localhost:8000/v1" },
    { provider: "x", baseUrl: "http://127.0.0.1:8080/v1" },
    { provider: "ollama", baseUrl: "http://[::1]:11434" },
    { provider: "x", baseUrl: "http://[::ffff:127.0.0.1]:8080/v1" },
    { provider: "x", baseUrl: "localhost:8000" },
    { provider: "x", baseUrl: "http://myhost.localhost:9000/v1" },
  ]) {
    assert.equal(isLocalProviderModel(model), true, JSON.stringify(model));
  }
});

test("a model server on the operator's network is local", () => {
  for (const model of [
    { provider: "x", baseUrl: "http://192.168.1.20:1234/v1" },
    { provider: "x", baseUrl: "http://10.0.5.9:8000/v1" },
    { provider: "x", baseUrl: "http://172.20.3.4:8000/v1" },
    { provider: "x", baseUrl: "http://169.254.7.7:8000/v1" },
    { provider: "x", baseUrl: "http://100.96.1.2:8000/v1" },
    { provider: "x", baseUrl: "http://host.local:8000/v1" },
    { provider: "x", baseUrl: "http://macb00kpr0m4.tail7795a5.ts.net:8000/v1" },
  ]) {
    assert.equal(isLocalProviderModel(model), true, JSON.stringify(model));
  }
});

test("a hosted API is not local, whatever its provider is called", () => {
  for (const model of [
    { provider: "anthropic", baseUrl: "https://api.anthropic.com" },
    { provider: "openai", baseUrl: "https://api.openai.com/v1" },
    { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
    // A provider named like a local server, pointed at a hosted address, keeps the budget.
    { provider: "ollama", baseUrl: "https://ollama.com/v1" },
    { provider: "openai", baseUrl: "https://100.128.1.1:8000/v1" },
  ]) {
    assert.equal(isLocalProviderModel(model), false, JSON.stringify(model));
  }
});

test("a model with no endpoint is local only for a known local server", () => {
  for (const provider of ["ollama", "lmstudio", "llama.cpp", "vllm", "omlx"]) {
    assert.equal(isLocalProviderModel({ provider }), true, provider);
  }
  for (const provider of ["anthropic", "openai", "google", "zenmux", ""]) {
    assert.equal(isLocalProviderModel({ provider }), false, provider);
  }
  assert.equal(isLocalProviderModel(null), false, "no model resolved keeps the budget on");
  assert.equal(isLocalProviderModel(undefined), false);
});

test("the host helpers answer the address, not the string", () => {
  assert.equal(hostOfBaseUrl("http://[::1]:11434"), "::1");
  assert.equal(hostOfBaseUrl("localhost:8000"), "localhost");
  assert.equal(hostOfBaseUrl("   "), null);
  assert.equal(hostOfBaseUrl(null), null);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("127.0.0.256"), false, "not an address");
  assert.equal(isLoopbackHost("api.localhost.example.com"), false, "the suffix belongs to the host");
  assert.equal(isPrivateHost("100.128.0.1"), false, "outside the 100.64.0.0/10 range");
  assert.equal(isPrivateHost("8.8.8.8"), false);
});
