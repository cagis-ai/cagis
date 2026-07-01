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
// authenticated with the shared AIREINS_GATEWAY_SECRET so a bare employee token can't pull provider
// keys), proxies the Anthropic Messages request to the primary, and on failure (5xx / 429 /
// timeout / connection) walks the fallback chain. Streaming (SSE) is piped through. Zero deps.
// MVP: Anthropic-format providers (baseUrl + key); Bedrock/Vertex adapters are phase-2.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { costFor } from "./pricing.mjs";
import { parseJsonUsage, makeSseScanner } from "./usage-extract.mjs";

const PORT = Number(process.env.PORT || process.env.AIREINS_LLM_PORT || 8093);
const REINS_BASE = String(process.env.AIREINS_API_BASE || "https://test-hrms.setupinsaudi.com/aireins/api").replace(/\/+$/, "");
const GW_SECRET = process.env.AIREINS_GATEWAY_SECRET || ""; // shared with the API; proves "I am the gateway" on /v1/routing
const CONNECT_TIMEOUT_MS = Number(process.env.AIREINS_LLM_CONNECT_TIMEOUT_MS || 30_000); // first-byte timeout (stream may run long after)
const MAX_BODY = Number(process.env.AIREINS_LLM_MAX_BODY || 10 * 1024 * 1024); // 10 MB request cap
const POLICY_TTL_MS = 30_000;
const policyCache = new Map(); // sha256(agentToken) -> { policy, exp }
const hashTok = (t) => createHash("sha256").update(String(t)).digest("hex");

function bearer(req) {
  const h = String(req.headers["authorization"] || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  return (m ? m[1] : String(req.headers["x-api-key"] || "")).trim(); // Claude Code sends the key as x-api-key
}

// Reject baseUrls that would let an admin exfiltrate the provider key or reach internal services
// (SSRF). Require HTTPS; block loopback/private/link-local/metadata. Returns the origin or null.
const ALLOW_INSECURE = process.env.AIREINS_LLM_ALLOW_INSECURE === "1"; // dev/test ONLY — allow http/localhost
function safeBaseUrl(base) {
  try {
    const u = new URL(base);
    if (ALLOW_INSECURE) return u.origin;
    if (u.protocol !== "https:") return null;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, ""); // strip IPv6 brackets so ::1/fc.. match
    if (h === "localhost" || h.endsWith(".internal") || h === "metadata.google.internal") return null;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0)/.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return null;
    if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) return null;
    return u.origin;
  } catch { return null; }
}

// Fetch the org routing policy from Reins. Returns { policy } | { error: "auth" | "unavailable" }.
async function getPolicy(token) {
  const key = hashTok(token);
  const c = policyCache.get(key);
  if (c && c.exp > Date.now()) return { policy: c.policy };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch(REINS_BASE + "/v1/routing", { method: "POST", headers: { authorization: `Bearer ${token}`, "x-reins-service": GW_SECRET, "content-type": "application/json" }, body: "{}", signal: ctrl.signal });
    clearTimeout(t);
    if (r.status === 401 || r.status === 403) return { error: "auth" };
    if (!r.ok) return { error: "unavailable" };
    const policy = await r.json();
    if (policyCache.size > 1000) policyCache.clear(); // crude bound
    policyCache.set(key, { policy, exp: Date.now() + POLICY_TTL_MS });
    return { policy };
  } catch { return { error: "unavailable" }; }
}

function resolveChain(policy) {
  const provs = policy.providers || {};
  const names = [policy.primary, ...(Array.isArray(policy.fallback) ? policy.fallback : [])].filter(Boolean);
  const seen = new Set();
  return names.filter((n) => !seen.has(n) && seen.add(n)).map((n) => ({ name: n, ...(provs[n] || {}) })).filter((p) => p.key || p.type === "bedrock" || p.type === "vertex");
}

// Send the Anthropic Messages request to one provider (validated origin). Bedrock/Vertex need
// SigV4/GCP-OAuth signing — phase-2 (returns 501 → treated as retryable so the chain moves on).
function providerRequest(provider, origin, bodyBuf, clientHeaders, signal) {
  if (provider.type && provider.type !== "anthropic") {
    return Promise.resolve(new Response(JSON.stringify({ type: "error", error: { type: "reins_provider_unsupported", message: `provider type '${provider.type}' not yet supported (phase 2)` } }), { status: 501, headers: { "content-type": "application/json" } }));
  }
  const headers = { "content-type": "application/json", "anthropic-version": clientHeaders["anthropic-version"] || "2023-06-01", "x-api-key": provider.key };
  if (clientHeaders["anthropic-beta"]) headers["anthropic-beta"] = clientHeaders["anthropic-beta"];
  return fetch(origin + "/v1/messages", { method: "POST", headers, body: bodyBuf, signal });
}

// Best-effort usage metering: once a proxied call finishes, compute cost and record a
// usage_events row (source="gateway") via the API. Fire-and-forget — a failure here never
// affects the already-sent client response. Auth = the caller's agent token + the shared
// service secret (same trust as POST /v1/routing).
async function reportUsage(token, provider, usage, latencyMs) {
  if (!usage || !usage.model) return; // nothing measurable (e.g. an error response)
  const { costUsd, matched } = costFor(usage.model, usage);
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    await fetch(REINS_BASE + "/v1/llm/usage", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-reins-service": GW_SECRET },
      body: JSON.stringify({
        provider: provider.name, providerType: provider.type || "anthropic", model: usage.model,
        input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0,
        cache_read_tokens: usage.cache_read_tokens || 0, cache_write_tokens: usage.cache_write_tokens || 0,
        cost_usd: costUsd, cost_matched: matched, latency_ms: latencyMs, channel: "cli",
      }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
  } catch { /* metering is best-effort; swallow */ }
}

const RELAY_HEADERS = ["cache-control", "request-id", "anthropic-ratelimit-requests-remaining", "anthropic-ratelimit-tokens-remaining", "retry-after"];
const isRetryable = (status) => status >= 500 || status === 429 || status === 408;
const errJson = (res, code, type, message) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type, message } }));
function readBody(req) {
  return new Promise((resolve, reject) => {
    const c = []; let n = 0;
    req.on("data", (x) => { n += x.length; if (n > MAX_BODY) { reject(new Error("body too large")); req.destroy(); } else c.push(x); });
    req.on("end", () => resolve(Buffer.concat(c)));
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  const path = (req.url || "/").split("?")[0].replace(/\/{2,}/g, "/");
  if (req.method === "GET" && path.endsWith("/healthz")) { res.writeHead(200).end("ok"); return; }
  if (req.method !== "POST" || !path.endsWith("/v1/messages")) { errJson(res, 404, "not_found", "Reins LLM gateway: POST /v1/messages only"); return; }

  const token = bearer(req);
  if (!token) { errJson(res, 401, "authentication_error", "Set ANTHROPIC_API_KEY to your Reins agent token."); return; }
  const { policy, error } = await getPolicy(token);
  if (error === "auth") { errJson(res, 401, "authentication_error", "Reins: token rejected."); return; }
  if (error === "unavailable" || !policy) { errJson(res, 503, "reins_unavailable", "Reins routing service unavailable — try again."); return; }
  if (!policy.enabled) { errJson(res, 503, "reins_routing_disabled", "Reins routing is off for your org — remove ANTHROPIC_BASE_URL to use the provider directly."); return; }

  const chain = resolveChain(policy);
  if (!chain.length) { errJson(res, 502, "reins_no_providers", "No usable providers configured in your routing policy."); return; }

  let bodyBuf;
  try { bodyBuf = await readBody(req); } catch { errJson(res, 413, "request_too_large", `Request body exceeds ${MAX_BODY} bytes.`); return; }
  const clientHeaders = { "anthropic-version": req.headers["anthropic-version"], "anthropic-beta": req.headers["anthropic-beta"] };

  let last = "";
  for (let i = 0; i < chain.length; i++) {
    const provider = chain[i];
    const origin = safeBaseUrl(String(provider.baseUrl || "https://api.anthropic.com"));
    if (!origin) { last = `${provider.name}→unsafe baseUrl (need https, non-private host)`; continue; }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), CONNECT_TIMEOUT_MS); // first-byte timeout; cleared once headers arrive
    let up;
    try { up = await providerRequest(provider, origin, bodyBuf, clientHeaders, ctrl.signal); clearTimeout(t); }
    catch (e) { clearTimeout(t); last = `${provider.name}→${e?.message || e}`; continue; }
    if (isRetryable(up.status) && i < chain.length - 1) { last = `${provider.name}→HTTP ${up.status}`; continue; } // failover before streaming starts
    const ct = up.headers.get("content-type") || "application/json";
    const headers = { "content-type": ct, "x-reins-provider": provider.name };
    for (const h of RELAY_HEADERS) { const v = up.headers.get(h); if (v) headers[h] = v; }
    res.writeHead(up.status, headers);
    const started = Date.now();
    const meter = (usage) => { if (up.status < 400) reportUsage(token, provider, usage, Date.now() - started); }; // 2xx only
    if (ct.includes("text/event-stream") && up.body) {
      // Stream through untouched; observe chunks in parallel to extract usage (no buffering).
      const scanner = makeSseScanner();
      const s = Readable.fromWeb(up.body);
      s.on("data", (c) => { try { scanner.push(c.toString("utf8")); } catch { /* ignore scan errors */ } });
      s.on("error", () => { try { res.end(); } catch { /* already closed */ } });
      s.on("end", () => meter(scanner.result()));
      s.pipe(res);
    } else {
      // Non-streaming JSON (small): read once, forward, then meter from the parsed body.
      const text = up.body ? await up.text() : "";
      res.end(text);
      meter(parseJsonUsage(text));
    }
    return;
  }
  errJson(res, 502, "reins_all_providers_failed", `All providers failed (last: ${last}).`);
});

server.requestTimeout = 0; // model streams run long; per-attempt first-byte timeout guards connects
server.keepAliveTimeout = 75_000;
server.headersTimeout = 76_000;

// Only listen when run directly (`node server.mjs`); importing for tests does not start a server.
const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) server.listen(PORT, () => console.log(`[reins-llm-gateway] :${PORT} → Reins ${REINS_BASE}  service-secret=${GW_SECRET ? "set" : "MISSING"}  (Anthropic Messages proxy; fallback on 5xx/429/timeout)`));

export { safeBaseUrl, resolveChain, isRetryable }; // exported for unit tests
