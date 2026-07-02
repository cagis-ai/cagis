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
import { parseJsonUsage, makeSseScanner, parseOpenAiUsage, makeOpenAiSseScanner } from "./usage-extract.mjs";
import { CircuitBreaker, applyAlias, withinRate } from "./controls.mjs";

const PORT = Number(process.env.PORT || process.env.AIREINS_LLM_PORT || 8093);
const REINS_BASE = String(process.env.AIREINS_API_BASE || "https://test-hrms.setupinsaudi.com/aireins/api").replace(/\/+$/, "");
const GW_SECRET = process.env.AIREINS_GATEWAY_SECRET || ""; // shared with the API; proves "I am the gateway" on /v1/routing
const CONNECT_TIMEOUT_MS = Number(process.env.AIREINS_LLM_CONNECT_TIMEOUT_MS || 30_000); // first-byte timeout (stream may run long after)
const MAX_BODY = Number(process.env.AIREINS_LLM_MAX_BODY || 10 * 1024 * 1024); // 10 MB request cap
const POLICY_TTL_MS = 30_000;
const policyCache = new Map(); // sha256(agentToken) -> { policy, exp }
// Fast-fail the control-plane fetch when Reins is down (else every request eats the 6s timeout).
const policyBreaker = new CircuitBreaker(Number(process.env.AIREINS_LLM_CB_THRESHOLD || 4), Number(process.env.AIREINS_LLM_CB_COOLDOWN_MS || 15_000));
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
  // Breaker open (control plane presumed down): serve a recently-cached policy if we have one,
  // else fast-fail instead of making every request wait out the 6s timeout.
  if (!policyBreaker.allow()) return c ? { policy: c.policy } : { error: "unavailable" };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch(REINS_BASE + "/v1/routing", { method: "POST", headers: { authorization: `Bearer ${token}`, "x-reins-service": GW_SECRET, "content-type": "application/json" }, body: "{}", signal: ctrl.signal });
    clearTimeout(t);
    if (r.status === 401 || r.status === 403) { policyBreaker.success(); return { error: "auth" }; } // reachable + definitive
    if (!r.ok) { policyBreaker.failure(); return c ? { policy: c.policy } : { error: "unavailable" }; }
    const policy = await r.json();
    policyBreaker.success();
    if (policyCache.size > 1000) policyCache.clear(); // crude bound
    policyCache.set(key, { policy, exp: Date.now() + POLICY_TTL_MS });
    return { policy };
  } catch { policyBreaker.failure(); return c ? { policy: c.policy } : { error: "unavailable" }; }
}

// A provider serves one API dialect: openai-type for /v1/chat/completions, anthropic/bedrock/vertex
// (same model class) for /v1/messages. Filter the chain to providers that speak the requested API.
function providerCompatible(type, api) {
  const t = type || "anthropic";
  return api === "openai" ? t === "openai" : (t === "anthropic" || t === "bedrock" || t === "vertex");
}
function resolveChain(policy, api = "anthropic") {
  const provs = policy.providers || {};
  const names = [policy.primary, ...(Array.isArray(policy.fallback) ? policy.fallback : [])].filter(Boolean);
  const seen = new Set();
  return names
    .filter((n) => !seen.has(n) && seen.add(n))
    .map((n) => ({ name: n, ...(provs[n] || {}) }))
    .filter((p) => providerCompatible(p.type, api))
    .filter((p) => p.key || p.type === "bedrock" || p.type === "vertex");
}

// Send the request to one provider (validated origin), in the dialect the client used.
//   openai    → POST {origin}/v1/chat/completions, Bearer key   (OpenAI + OpenAI-compatible)
//   anthropic → POST {origin}/v1/messages, x-api-key             (Anthropic API)
// Bedrock/Vertex (same-model resilience on the anthropic path) need SigV4 / GCP-OAuth signing —
// P2b (returns 501 → treated as retryable so the chain moves on).
function providerRequest(provider, origin, bodyBuf, clientHeaders, signal, api = "anthropic") {
  if (api === "openai") {
    return fetch(origin + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${provider.key}` },
      body: bodyBuf, signal,
    });
  }
  if (provider.type && provider.type !== "anthropic") {
    return Promise.resolve(new Response(JSON.stringify({ type: "error", error: { type: "reins_provider_unsupported", message: `provider type '${provider.type}' not yet supported (P2b: Bedrock/Vertex signing)` } }), { status: 501, headers: { "content-type": "application/json" } }));
  }
  const headers = { "content-type": "application/json", "anthropic-version": clientHeaders["anthropic-version"] || "2023-06-01", "x-api-key": provider.key };
  if (clientHeaders["anthropic-beta"]) headers["anthropic-beta"] = clientHeaders["anthropic-beta"];
  return fetch(origin + "/v1/messages", { method: "POST", headers, body: bodyBuf, signal });
}

// Ensure OpenAI streaming responses carry usage (only emitted when stream_options.include_usage is
// set). Parse-and-augment the body; forward as-is on any parse failure or non-stream request.
function forceOpenAiStreamUsage(bodyBuf) {
  try {
    const j = JSON.parse(bodyBuf.toString("utf8"));
    if (j && j.stream === true && !(j.stream_options && j.stream_options.include_usage)) {
      j.stream_options = { ...(j.stream_options || {}), include_usage: true };
      return Buffer.from(JSON.stringify(j));
    }
  } catch { /* forward original */ }
  return bodyBuf;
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
  } catch (e) { console.warn(`[reins-llm-gateway] usage metering failed (${provider?.name}/${usage.model}): ${e?.message || e}`); } // best-effort; never blocks the proxied call
}

const RELAY_HEADERS = ["cache-control", "request-id", "anthropic-ratelimit-requests-remaining", "anthropic-ratelimit-tokens-remaining", "retry-after"];
const isRetryable = (status) => status >= 500 || status === 429 || status === 408;

// Budget gate: the /v1/routing response carries a budget verdict (computed by the API off usage).
// Return the client error to send when hard-blocked, else null (allowed — warn mode still proceeds).
function budgetError(policy) {
  const b = policy && policy.budget;
  if (b && b.blocked) return { code: 429, type: "reins_budget_exceeded", message: b.reason || "LLM budget exceeded for your org." };
  return null;
}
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
  // Dialect is chosen by the path: OpenAI clients hit /v1/chat/completions, Anthropic /v1/messages.
  const api = path.endsWith("/v1/chat/completions") ? "openai" : path.endsWith("/v1/messages") ? "anthropic" : null;
  if (req.method !== "POST" || !api) { errJson(res, 404, "not_found", "Reins LLM gateway: POST /v1/messages (Anthropic) or /v1/chat/completions (OpenAI)."); return; }
  // Emit errors in the caller's dialect so its SDK can parse them.
  const emitErr = (code, type, message) => api === "openai"
    ? res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ error: { message, type, code: type } }))
    : errJson(res, code, type, message);

  const token = bearer(req);
  if (!token) { emitErr(401, "authentication_error", "Set your Reins agent token as the API key."); return; }
  const { policy, error } = await getPolicy(token);
  if (error === "auth") { emitErr(401, "authentication_error", "Reins: token rejected."); return; }
  if (error === "unavailable" || !policy) { emitErr(503, "reins_unavailable", "Reins routing service unavailable — try again."); return; }
  if (!policy.enabled) { emitErr(503, "reins_routing_disabled", "Reins routing is off for your org — point the client at the provider directly."); return; }
  const be = budgetError(policy);
  if (be) { emitErr(be.code, be.type, be.message); return; } // hard budget block (warn mode falls through)
  // P3b quota: per-org requests/minute (0/absent = unlimited). Keyed by token hash.
  if (!withinRate(hashTok(token), Number(policy.rateLimitPerMin) || 0)) { emitErr(429, "reins_rate_limited", "Request rate limit exceeded for your org — slow down."); return; }

  const chain = resolveChain(policy, api);
  if (!chain.length) { emitErr(502, "reins_no_providers", `No usable ${api} providers configured in your routing policy.`); return; }

  let bodyBuf;
  try { bodyBuf = await readBody(req); } catch { emitErr(413, "request_too_large", `Request body exceeds ${MAX_BODY} bytes.`); return; }
  const clientHeaders = { "anthropic-version": req.headers["anthropic-version"], "anthropic-beta": req.headers["anthropic-beta"] };
  // P3b model alias: rewrite a friendly model name (e.g. reins-fast) per the org's policy.aliases.
  const aliasBody = applyAlias(bodyBuf, policy.aliases).body;
  const outBody = api === "openai" ? forceOpenAiStreamUsage(aliasBody) : aliasBody; // + force usage in OpenAI streams
  const defaultOrigin = api === "openai" ? "https://api.openai.com" : "https://api.anthropic.com";

  let last = "";
  for (let i = 0; i < chain.length; i++) {
    const provider = chain[i];
    const origin = safeBaseUrl(String(provider.baseUrl || defaultOrigin));
    if (!origin) { last = `${provider.name}→unsafe baseUrl (need https, non-private host)`; continue; }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), CONNECT_TIMEOUT_MS); // first-byte timeout; cleared once headers arrive
    let up;
    try { up = await providerRequest(provider, origin, outBody, clientHeaders, ctrl.signal, api); clearTimeout(t); }
    catch (e) { clearTimeout(t); last = `${provider.name}→${e?.message || e}`; continue; }
    if (isRetryable(up.status) && i < chain.length - 1) { last = `${provider.name}→HTTP ${up.status}`; continue; } // failover before streaming starts
    const ct = up.headers.get("content-type") || "application/json";
    const headers = { "content-type": ct, "x-reins-provider": provider.name, ...(policy.budget && policy.budget.over ? { "x-reins-budget": "over" } : {}) };
    for (const h of RELAY_HEADERS) { const v = up.headers.get(h); if (v) headers[h] = v; }
    res.writeHead(up.status, headers);
    const started = Date.now();
    const meter = (usage) => { if (up.status < 400) reportUsage(token, provider, usage, Date.now() - started); }; // 2xx only
    if (ct.includes("text/event-stream") && up.body) {
      // Stream through untouched; observe chunks in parallel to extract usage (no buffering).
      const scanner = api === "openai" ? makeOpenAiSseScanner() : makeSseScanner();
      const s = Readable.fromWeb(up.body);
      s.on("data", (c) => { try { scanner.push(c.toString("utf8")); } catch { /* ignore scan errors */ } });
      s.on("error", () => { try { res.end(); } catch { /* already closed */ } });
      s.on("end", () => meter(scanner.result()));
      s.pipe(res);
    } else {
      // Non-streaming JSON (small): read once, forward, then meter from the parsed body.
      const text = up.body ? await up.text() : "";
      res.end(text);
      meter(api === "openai" ? parseOpenAiUsage(text) : parseJsonUsage(text));
    }
    return;
  }
  emitErr(502, "reins_all_providers_failed", `All providers failed (last: ${last}).`);
});

server.requestTimeout = 0; // model streams run long; per-attempt first-byte timeout guards connects
server.keepAliveTimeout = 75_000;
server.headersTimeout = 76_000;

// Only listen when run directly (`node server.mjs`); importing for tests does not start a server.
const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) server.listen(PORT, () => console.log(`[reins-llm-gateway] :${PORT} → Reins ${REINS_BASE}  service-secret=${GW_SECRET ? "set" : "MISSING"}  (Anthropic Messages proxy; fallback on 5xx/429/timeout)`));

export { safeBaseUrl, resolveChain, isRetryable, forceOpenAiStreamUsage, budgetError }; // exported for unit tests
