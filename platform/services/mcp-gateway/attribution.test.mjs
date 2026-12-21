// MCP gateway: agent attribution on the calls it makes to the CAGIS API. Every gate decision and injection
// finding the gateway reports is labelled "mcp-gateway", and attested with the gateway service secret
// (x-cagis-service): the API keeps that server-side label only for an attested call and files any other
// client claiming it under "other". Without this, claude.ai / Cowork decisions were recorded as claude-code.
// Runs on `node --test` (no DB, no network: fetch is stubbed).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

// The gateway reads its service secret once, at import, so set it before the dynamic import below.
const GW = "gw-attribution-unit-test-value";
process.env.CAGIS_GATEWAY_SECRET = GW;
process.env.CAGIS_API_BASE = "http://api.invalid/api";
const { gate, reportInjection } = await import("./server.mjs");

const TOKEN = "cagis_unit_test_agent_token_value";
let sent;
const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 201, json: async () => ({ decision: "allow" }) };
  };
});
after(() => { globalThis.fetch = realFetch; });

test("gate: the evaluate call names the agent (source mcp-gateway) and is attested with the service secret", async () => {
  sent = [];
  const out = await gate(TOKEN, "mcp:deploy", "deploy(env=prod)", "high", []);
  assert.deepEqual(out, { proceed: true, text: "" });
  assert.equal(sent.length, 1);
  const [ev] = sent;
  assert.equal(ev.url, "http://api.invalid/api/v1/policy/evaluate");
  assert.equal(ev.body.source, "mcp-gateway");
  assert.equal(ev.body.toolName, "mcp:deploy");
  assert.equal(ev.headers["x-cagis-service"], GW);
  assert.equal(ev.headers.authorization, `Bearer ${TOKEN}`, "still the user's own token: the decision stays per-user");
});

test("reportInjection: findings name the agent (agent mcp-gateway) and are attested", () => {
  sent = [];
  reportInjection(TOKEN, "mcp:output:fetch", [{ id: "injection.override", severity: "high" }]);
  assert.equal(sent.length, 1);
  const [f] = sent;
  assert.equal(f.url, "http://api.invalid/api/v1/security/injection");
  assert.equal(f.body.agent, "mcp-gateway");
  assert.equal(f.body.surface, "mcp:output:fetch", "the surface is unchanged");
  assert.deepEqual(f.body.findings, [{ id: "injection.override", severity: "high", count: 1 }]);
  assert.equal(f.headers["x-cagis-service"], GW);
});

test("reportInjection: nothing to report → no call", () => {
  sent = [];
  reportInjection(TOKEN, "mcp:output:x", []);
  reportInjection("", "mcp:output:x", [{ id: "injection.a", severity: "low" }]);
  assert.equal(sent.length, 0);
});
