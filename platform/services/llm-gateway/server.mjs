#!/usr/bin/env node
// CAGIS LLM gateway — a model-API proxy that sits between coding tools and the providers, so a
// tenant can opt into RESILIENCE + cost routing on their own terms. Default = passthrough to the
// tenant's primary provider; it only reroutes when a scenario the tenant enabled fires (primary
// unavailable / rate-limited → fallback chain). Complements CAGIS' tool-call governance.
// See platform/docs/llm-gateway-design.md.
//
// Integration: set in the coding tool
//   ANTHROPIC_BASE_URL = https://<host>/cagis/llm
//   ANTHROPIC_API_KEY  = <your CAGIS agent token>     (the gateway swaps in the real provider key)
// The gateway reads the agent token, fetches the org's routingPolicy from CAGIS (POST /v1/routing,
// authenticated with the shared CAGIS_GATEWAY_SECRET so a bare employee token can't pull provider
// keys), proxies the Anthropic Messages request to the primary, and on failure (5xx / 429 /
// timeout / connection) walks the fallback chain. Streaming (SSE) is piped through. Zero deps.
// MVP: Anthropic-format providers (baseUrl + key); Bedrock/Vertex adapters are phase-2.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { costFor, isConcreteModel } from "./pricing.mjs";
import { parseJsonUsage, makeSseScanner, parseOpenAiUsage, makeOpenAiSseScanner } from "./usage-extract.mjs";
import { CircuitBreaker, applyAlias, withinRate } from "./controls.mjs";
import { createSpool } from "./spool.mjs";

const PORT = Number(process.env.PORT || process.env.CAGIS_LLM_PORT || 8093);
const CAGIS_BASE = String(process.env.CAGIS_API_BASE || "https://test-hrms.setupinsaudi.com/cagis/api").replace(/\/+$/, "");
const GW_SECRET = process.env.CAGIS_GATEWAY_SECRET || ""; // shared with the API; proves "I am the gateway" on /v1/routing
const CONNECT_TIMEOUT_MS = Number(process.env.CAGIS_LLM_CONNECT_TIMEOUT_MS || 30_000); // first-byte timeout (stream may run long after)
const MAX_BODY = Number(process.env.CAGIS_LLM_MAX_BODY || 10 * 1024 * 1024); // 10 MB request cap
const POLICY_TTL_MS = 30_000;
const policyCache = new Map(); // sha256(agentToken) -> { policy, exp }
// Fast-fail the control-plane fetch when CAGIS is down (else every request eats the 6s timeout).
const policyBreaker = new CircuitBreaker(Number(process.env.CAGIS_LLM_CB_THRESHOLD || 4), Number(process.env.CAGIS_LLM_CB_COOLDOWN_MS || 15_000));
const hashTok = (t) => createHash("sha256").update(String(t)).digest("hex");

function bearer(req) {
  const h = String(req.headers["authorization"] || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  return (m ? m[1] : String(req.headers["x-api-key"] || "")).trim(); // Claude Code sends the key as x-api-key
}

// Reject baseUrls that would let an admin exfiltrate the provider key or reach internal services
// (SSRF). Require HTTPS; block loopback/private/link-local/metadata. Returns the origin or null.
const ALLOW_INSECURE = process.env.CAGIS_LLM_ALLOW_INSECURE === "1"; // dev/test ONLY — allow http/localhost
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

// Fetch the org routing policy from CAGIS. Returns { policy } | { error: "auth" | "unavailable" }.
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
    const r = await fetch(CAGIS_BASE + "/v1/routing", { method: "POST", headers: { authorization: `Bearer ${token}`, "x-cagis-service": GW_SECRET, "content-type": "application/json" }, body: "{}", signal: ctrl.signal });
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
    return Promise.resolve(new Response(JSON.stringify({ type: "error", error: { type: "cagis_provider_unsupported", message: `provider type '${provider.type}' not yet supported (P2b: Bedrock/Vertex signing)` } }), { status: 501, headers: { "content-type": "application/json" } }));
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

// Deliver one usage record to CAGIS. Throws on failure so the spool retries it. Auth = the
// caller's agent token + the shared service secret (same trust as POST /v1/routing).
async function sendUsage({ token, body }) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch(CAGIS_BASE + "/v1/llm/usage", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-cagis-service": GW_SECRET },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    // Mark definitive 4xx (bad request / revoked-or-rotated token / forbidden) as terminal so the
    // spool drops the record instead of retrying it forever and head-of-line-blocking the queue.
    // 429 and 5xx are transient (retry with backoff).
    if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.terminal = r.status >= 400 && r.status < 500 && r.status !== 429; throw e; }
  } finally { clearTimeout(t); }
}
const usageSpool = createSpool(sendUsage);

// Meter one proxied CALL exactly once. `outcome` = ok | partial (stream aborted mid-flight) |
// error (provider failure / all-failed). Price only when the response carried a model+usage; an
// error/partial row still records the call (tokens 0) so error rate and retry cost are visible.
// Durable: a failed POST is spooled and retried, deduped server-side by dedupe_key. Never throws.
function reportCall(token, provider, { usage, latencyMs, outcome, status, attempts, error, dedupeKey, aliasedFrom }) {
  const priced = usage && usage.model ? costFor(usage.model, usage) : { costUsd: 0, matched: false };
  // Cost-optimization savings: credit (baseline − actual) only when routing downgraded a REAL model
  // to a cheaper one. The requested name must be a CONCRETE vendor model id (a friendly alias like
  // "cagis-fast" has no meaningful counterfactual → $0, honestly), both sides must price, and they
  // must be DIFFERENT families (a genuine cross-family downgrade) — so a marketing name can't inflate
  // savings and a same-family alias can't credit phantom savings.
  let savedUsd = 0, baselineModel = null;
  if (aliasedFrom && usage && usage.model && aliasedFrom !== usage.model && isConcreteModel(aliasedFrom)) {
    const baseline = costFor(aliasedFrom, usage);
    if (baseline.matched && priced.matched && baseline.family !== priced.family && baseline.costUsd > priced.costUsd) {
      savedUsd = +(baseline.costUsd - priced.costUsd).toFixed(6);
      baselineModel = aliasedFrom;
    }
  }
  const body = {
    dedupe_key: dedupeKey,
    provider: provider?.name || null, providerType: provider?.type || "anthropic", model: usage?.model || null,
    input_tokens: usage?.input_tokens || 0, output_tokens: usage?.output_tokens || 0,
    cache_read_tokens: usage?.cache_read_tokens || 0, cache_write_tokens: usage?.cache_write_tokens || 0,
    cost_usd: priced.costUsd, cost_matched: priced.matched, saved_usd: savedUsd, baseline_model: baselineModel,
    latency_ms: latencyMs || 0, channel: "cli",
    outcome: outcome || "ok", status: status || 0, attempts: attempts || 1, error: error ? String(error).slice(0, 300) : null,
  };
  usageSpool.report({ token, body }); // fire-and-forget; durably retried on failure
}

const RELAY_HEADERS = ["cache-control", "request-id", "anthropic-ratelimit-requests-remaining", "anthropic-ratelimit-tokens-remaining", "retry-after"];
const isRetryable = (status) => status >= 500 || status === 429 || status === 408;

// Budget gate: the /v1/routing response carries a budget verdict (computed by the API off usage).
// Return the client error to send when hard-blocked, else null (allowed — warn mode still proceeds).
function budgetError(policy) {
  const b = policy && policy.budget;
  if (b && b.blocked) return { code: 429, type: "cagis_budget_exceeded", message: b.reason || "LLM budget exceeded for your org." };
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
  if (req.method !== "POST" || !api) { errJson(res, 404, "not_found", "CAGIS LLM gateway: POST /v1/messages (Anthropic) or /v1/chat/completions (OpenAI)."); return; }
  // Emit errors in the caller's dialect so its SDK can parse them.
  const emitErr = (code, type, message) => api === "openai"
    ? res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ error: { message, type, code: type } }))
    : errJson(res, code, type, message);

  const token = bearer(req);
  if (!token) { emitErr(401, "authentication_error", "Set your CAGIS agent token as the API key."); return; }
  const { policy, error } = await getPolicy(token);
  if (error === "auth") { emitErr(401, "authentication_error", "CAGIS: token rejected."); return; }
  if (error === "unavailable" || !policy) { emitErr(503, "cagis_unavailable", "CAGIS routing service unavailable — try again."); return; }
  if (!policy.enabled) { emitErr(503, "cagis_routing_disabled", "CAGIS routing is off for your org — point the client at the provider directly."); return; }
  const be = budgetError(policy);
  if (be) { emitErr(be.code, be.type, be.message); return; } // hard budget block (warn mode falls through)
  // P3b quota: per-org requests/minute (0/absent = unlimited). Keyed by token hash.
  if (!withinRate(hashTok(token), Number(policy.rateLimitPerMin) || 0)) { emitErr(429, "cagis_rate_limited", "Request rate limit exceeded for your org — slow down."); return; }

  const chain = resolveChain(policy, api);
  if (!chain.length) { emitErr(502, "cagis_no_providers", `No usable ${api} providers configured in your routing policy.`); return; }

  let bodyBuf;
  try { bodyBuf = await readBody(req); } catch { emitErr(413, "request_too_large", `Request body exceeds ${MAX_BODY} bytes.`); return; }
  const clientHeaders = { "anthropic-version": req.headers["anthropic-version"], "anthropic-beta": req.headers["anthropic-beta"] };
  // P3b model alias: rewrite a friendly model name (e.g. cagis-fast) per the org's policy.aliases.
  const aliasResult = applyAlias(bodyBuf, policy.aliases);
  const aliasBody = aliasResult.body;
  const aliasedFrom = aliasResult.aliased?.from || null; // the client's requested (baseline) model when substituted
  const outBody = api === "openai" ? forceOpenAiStreamUsage(aliasBody) : aliasBody; // + force usage in OpenAI streams
  const defaultOrigin = api === "openai" ? "https://api.openai.com" : "https://api.anthropic.com";

  let last = "", attempt = 0;
  const callId = randomUUID(); // stable idempotency key for this call's usage report(s)
  for (let i = 0; i < chain.length; i++) {
    const provider = chain[i];
    attempt = i + 1;
    const origin = safeBaseUrl(String(provider.baseUrl || defaultOrigin));
    if (!origin) { last = `${provider.name}→unsafe baseUrl (need https, non-private host)`; continue; }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), CONNECT_TIMEOUT_MS); // first-byte timeout; cleared once headers arrive
    let up;
    try { up = await providerRequest(provider, origin, outBody, clientHeaders, ctrl.signal, api); clearTimeout(t); }
    catch (e) { clearTimeout(t); last = `${provider.name}→${e?.message || e}`; continue; }
    if (isRetryable(up.status) && i < chain.length - 1) { last = `${provider.name}→HTTP ${up.status}`; continue; } // failover before streaming starts
    const ct = up.headers.get("content-type") || "application/json";
    const headers = { "content-type": ct, "x-cagis-provider": provider.name, ...(policy.budget && policy.budget.over ? { "x-cagis-budget": "over" } : {}) };
    for (const h of RELAY_HEADERS) { const v = up.headers.get(h); if (v) headers[h] = v; }
    res.writeHead(up.status, headers);
    const started = Date.now();
    // Prefer the provider's request-id as the idempotency key (stable across gateway restarts);
    // fall back to our per-call id. Meter exactly once via the `reported` guard.
    const dedupeKey = up.headers.get("request-id") || up.headers.get("x-request-id") || callId;
    let reported = false;
    const report = (usage, outcome) => { if (reported) return; reported = true; reportCall(token, provider, { usage, latencyMs: Date.now() - started, outcome, status: up.status, attempts: attempt, error: outcome === "error" ? `HTTP ${up.status}` : null, dedupeKey, aliasedFrom }); };

    if (up.status >= 400) {
      // Terminal provider error returned to the client — record it (reliability signal), no tokens.
      const text = up.body ? await up.text() : "";
      res.end(text);
      report(null, "error");
      return;
    }
    if (ct.includes("text/event-stream") && up.body) {
      // Stream through untouched; observe chunks in parallel to extract usage (no buffering).
      const scanner = api === "openai" ? makeOpenAiSseScanner() : makeSseScanner();
      const s = Readable.fromWeb(up.body);
      s.on("data", (c) => { try { scanner.push(c.toString("utf8")); } catch { /* ignore scan errors */ } });
      s.on("end", () => report(scanner.result(), "ok"));
      // Upstream errored, or the client disconnected mid-stream: the provider still generated (and
      // billed) whatever streamed so far — record the partial usage rather than dropping it.
      s.on("error", () => { report(scanner.result(), "partial"); try { res.end(); } catch { /* already closed */ } });
      res.on("close", () => { if (!reported) report(scanner.result(), "partial"); try { s.destroy(); } catch { /* noop */ } });
      s.pipe(res);
    } else {
      // Non-streaming JSON (small): read once, forward, then meter from the parsed body.
      const text = up.body ? await up.text() : "";
      res.end(text);
      report(api === "openai" ? parseOpenAiUsage(text) : parseJsonUsage(text), "ok");
    }
    return;
  }
  emitErr(502, "cagis_all_providers_failed", `All providers failed (last: ${last}).`);
  // Every attempt failed — record the call so failover exhaustion shows up in reliability analytics.
  reportCall(token, null, { outcome: "error", status: 502, attempts: attempt || chain.length, error: last, dedupeKey: callId });
});

server.requestTimeout = 0; // model streams run long; per-attempt first-byte timeout guards connects
server.keepAliveTimeout = 75_000;
server.headersTimeout = 76_000;

// Only listen when run directly (`node server.mjs`); importing for tests does not start a server.
const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) server.listen(PORT, () => console.log(`[cagis-llm-gateway] :${PORT} → CAGIS ${CAGIS_BASE}  service-secret=${GW_SECRET ? "set" : "MISSING"}  (Anthropic Messages proxy; fallback on 5xx/429/timeout)`));

export { safeBaseUrl, resolveChain, isRetryable, forceOpenAiStreamUsage, budgetError }; // exported for unit tests
