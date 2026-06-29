#!/usr/bin/env node
// Reins LLM gateway — a model-API proxy that sits between coding tools and the providers, so a
// tenant can opt into RESILIENCE + cost routing on their own terms. Default = passthrough to the
// tenant's primary provider; it only reroutes when a scenario the tenant enabled fires (primary
// unavailable / rate-limited → fallback chain). Complements Reins' tool-call governance.
// See platform/docs/llm-gateway-design.md.
//
// Integration: set in the coding tool
//   ANTHROPIC_BASE_URL = https://<host>/aireins/llm
//   ANTHROPIC_API_KEY  = <your Reins agent token>     (the gateway swaps in the real provider key)
// The gateway reads the agent token, fetches the org's routingPolicy from Reins (POST /v1/routing,
// provider keys decrypted server-side), proxies the Anthropic Messages request to the primary, and
// on failure (5xx / 429 / connection) walks the fallback chain. Streaming (SSE) is piped through.
// Zero deps (Node built-ins). MVP: Anthropic-format providers (baseUrl + key); Bedrock/Vertex
// adapters are phase-2 (need SigV4 / GCP-OAuth signing — see providerRequest()).
import { createServer } from "node:http";
import { Readable } from "node:stream";

const PORT = Number(process.env.PORT || process.env.AIREINS_LLM_PORT || 8093);
const REINS_BASE = String(process.env.AIREINS_API_BASE || "https://test-hrms.setupinsaudi.com/aireins/api").replace(/\/+$/, "");
const POLICY_TTL_MS = 30_000;
const policyCache = new Map(); // agentToken -> { policy, exp }

function bearer(req) {
  const h = String(req.headers["authorization"] || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  return (m ? m[1] : String(req.headers["x-api-key"] || "")).trim(); // Claude Code sends the key as x-api-key
}

// Fetch the org's routing policy (with decrypted provider keys) from Reins, keyed by the agent token.
async function getPolicy(token) {
  const c = policyCache.get(token);
  if (c && c.exp > Date.now()) return c.policy;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch(REINS_BASE + "/v1/routing", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}", signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const policy = await r.json();
    policyCache.set(token, { policy, exp: Date.now() + POLICY_TTL_MS });
    return policy;
  } catch { return null; }
}

// Resolve the ordered provider chain: primary first, then the fallback list. Each entry is a
// provider config { name, type, baseUrl, key } from the policy's providers map.
function resolveChain(policy) {
  const provs = policy.providers || {};
  const names = [policy.primary, ...(Array.isArray(policy.fallback) ? policy.fallback : [])].filter(Boolean);
  const seen = new Set();
  return names.filter((n) => !seen.has(n) && seen.add(n)).map((n) => ({ name: n, ...(provs[n] || {}) })).filter((p) => p.key || p.type === "bedrock" || p.type === "vertex");
}

// Send the Anthropic Messages request to one provider. MVP supports type "anthropic" (Anthropic
// Messages over HTTP, x-api-key) — covers api.anthropic.com + any Anthropic-compatible endpoint.
function providerRequest(provider, bodyBuf, clientHeaders, signal) {
  if (provider.type && provider.type !== "anthropic") {
    // Bedrock (SigV4) / Vertex (GCP OAuth) need request signing — phase-2 adapters.
    return Promise.resolve(new Response(JSON.stringify({ error: { type: "reins_provider_unsupported", message: `provider type '${provider.type}' not yet supported (phase 2)` } }), { status: 501, headers: { "content-type": "application/json" } }));
  }
  const base = String(provider.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  const headers = {
    "content-type": "application/json",
    "anthropic-version": clientHeaders["anthropic-version"] || "2023-06-01",
    "x-api-key": provider.key,
  };
  if (clientHeaders["anthropic-beta"]) headers["anthropic-beta"] = clientHeaders["anthropic-beta"];
  return fetch(base + "/v1/messages", { method: "POST", headers, body: bodyBuf, signal });
}

const isRetryable = (status) => status >= 500 || status === 429 || status === 408;
const readBody = (req) => new Promise((resolve) => { const c = []; req.on("data", (x) => c.push(x)); req.on("end", () => resolve(Buffer.concat(c))); });
const errJson = (res, code, type, message) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type, message } }));

const server = createServer(async (req, res) => {
  const path = (req.url || "/").split("?")[0].replace(/\/{2,}/g, "/");
  if (req.method === "GET" && path.endsWith("/healthz")) { res.writeHead(200).end("ok"); return; }
  if (req.method !== "POST" || !path.endsWith("/v1/messages")) { errJson(res, 404, "not_found", "Reins LLM gateway: POST /v1/messages only"); return; }

  const token = bearer(req);
  if (!token) { errJson(res, 401, "authentication_error", "Set ANTHROPIC_API_KEY to your Reins agent token."); return; }
  const policy = await getPolicy(token);
  if (!policy) { errJson(res, 401, "authentication_error", "Reins: token rejected or routing unavailable."); return; }
  if (!policy.enabled) { errJson(res, 503, "reins_routing_disabled", "Reins routing is off for your org — remove ANTHROPIC_BASE_URL to use the provider directly."); return; }

  const chain = resolveChain(policy);
  if (!chain.length) { errJson(res, 502, "reins_no_providers", "No usable providers configured in your routing policy."); return; }

  const bodyBuf = await readBody(req);
  const clientHeaders = { "anthropic-version": req.headers["anthropic-version"], "anthropic-beta": req.headers["anthropic-beta"] };
  let last = "";
  for (let i = 0; i < chain.length; i++) {
    const provider = chain[i];
    try {
      const ctrl = new AbortController();
      const up = await providerRequest(provider, bodyBuf, clientHeaders, ctrl.signal);
      if (isRetryable(up.status) && i < chain.length - 1) { last = `${provider.name}→HTTP ${up.status}`; continue; } // failover before streaming starts
      // Relay status + body (streaming SSE or JSON) straight through; tag which provider served.
      const headers = { "content-type": up.headers.get("content-type") || "application/json", "x-reins-provider": provider.name };
      res.writeHead(up.status, headers);
      if (up.body) { Readable.fromWeb(up.body).pipe(res); } else { res.end(await up.text()); }
      return;
    } catch (e) {
      last = `${provider.name}→${e?.message || e}`;
      if (i === chain.length - 1) break;
    }
  }
  errJson(res, 502, "reins_all_providers_failed", `All providers failed (last: ${last}).`);
});

server.requestTimeout = 0;
server.keepAliveTimeout = 75_000;
server.headersTimeout = 76_000;
server.listen(PORT, () => console.log(`[reins-llm-gateway] :${PORT} → Reins ${REINS_BASE}  (Anthropic Messages proxy; fallback on 5xx/429/timeout)`));
