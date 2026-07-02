# Reins LLM gateway — tenant-configurable model routing (design)

Status: **design** (net-new component). A model-API proxy that sits between coding tools and the
model providers, so a tenant can opt into **resilience + cost** routing **on their own terms**. It
complements (does not replace) the existing Reins layers: hooks gate *tool calls*; this gates/routes
*model calls*.

## Core principle: passthrough by default, deviate only on configured triggers
Enabling the gateway must NOT silently change which model serves a request. Default = **passthrough**
to the tenant's chosen primary. The gateway only deviates when a scenario the tenant explicitly
turned on fires (primary down, rate-limited, cost cap, or an opt-in cost rule). This avoids the
quality/ToS/governance traps of blind cheap-routing — and matches the headline ask: *fallback when
the model is down*.

## Where it sits
```
Claude Code / Codex / Cursor  --(ANTHROPIC_BASE_URL / OpenAI base URL)-->  Reins LLM gateway
      -> per-org routing policy -> provider (Anthropic API | Bedrock/Vertex Claude | … ) -> stream back
      (+ usage/cost recorded, + optional inline DLP/audit — same control plane)
```
A new service (e.g. `:8093`, nginx `/aireins/llm`), authenticated by the agent token (same as the
MCP gateway). Speaks the **Anthropic Messages API** first (Claude Code/Cursor), OpenAI format later
(Codex). Must support **streaming** (SSE passthrough).

## Tenant routing policy (per-org `routingPolicy` jsonb — like `permissionPolicy`/`escalationChain`)
```jsonc
{
  "enabled": false,                       // opt-in per tenant; off = gateway not used
  "primary": "anthropic",                 // default provider; passthrough to it
  "providers": {                          // creds AES-encrypted at rest (like connector keys)
    "anthropic":      { "type": "anthropic", "key": "enc:…" },
    "bedrock_claude": { "type": "bedrock",  "region": "…", "key": "enc:…" },
    "vertex_claude":  { "type": "vertex",   "project": "…", "key": "enc:…" }
  },
  "scenarios": [                          // ordered; first matching trigger wins
    { "when": "unavailable", "action": "fallback",
      "chain": ["bedrock_claude", "vertex_claude"] },     // 5xx / timeout / connection error
    { "when": "rate_limited", "action": "fallback",        // HTTP 429
      "chain": ["bedrock_claude"] },
    { "when": "cost_cap",  "limitUsd": 500, "window": "month",
      "action": "deny" },                                  // or "downgrade" to a cheaper model
    { "when": "model_in", "models": ["haiku"], "action": "route",
      "to": "cheap_provider" }                             // OPT-IN cost routing for low-stakes
  ]
}
```
Scenario triggers a tenant can choose (each independently on/off):
- **`unavailable`** — primary returns 5xx / times out / connection error → try the fallback chain
  (recommended: same model class on another provider — Anthropic API → Bedrock → Vertex — so **no
  quality change**, just resilience). *This is the headline use.*
- **`rate_limited`** — 429 → failover to keep the session alive.
- **`cost_cap`** — per-org/user USD spend ceiling → `deny` (fail to native) or `downgrade`.
- **`model_in` / cost routing** — explicit opt-in: route chosen models/low-stakes work to a cheaper
  provider. Off by default (this is the risky one — quality + data-to-third-party).

## Composition with Reins governance (the differentiator vs. OmniRoute)
Because model traffic flows through Reins, the gateway can **audit + DLP-scan** prompts/responses
inline (today that's done out-of-band via OTEL raw-body capture; this makes it first-class) and
attribute **usage + cost per user/org** for the existing dashboards. So Reins stays the governed
control plane while adding resilience/cost — *governed routing*, not blind routing.

## Hard caveats (design must surface these to the tenant)
- **Subscription vs API key:** pointing `ANTHROPIC_BASE_URL` at the gateway uses **metered API keys**,
  not a Claude *subscription*. Tenants on subscriptions should NOT route through it (it'd cost more /
  break subscription auth). Gateway is for **API-key** tenants. UI must say this.
- **Reliability dependency:** if the gateway is down, every routed tool is down → it must be highly
  available + fail safe. Provide an easy "bypass" (disable → clients fall back to direct provider).
- **Same-model fallback is safe; cross-model/cheap routing is a deliberate tradeoff** (quality, and
  data going to third-party providers) — keep it opt-in + per-scenario.
- **Streaming + long requests:** reuse the `requestTimeout=0` / keepalive fixes from the API.

## MVP scope (status)
1. ✅ Anthropic Messages **passthrough** proxy w/ **streaming**, agent-token auth —
   `platform/services/llm-gateway/server.mjs` (fallback smoke-tested).
2. ✅ Per-org `routingPolicy` {enabled, primary, fallback[], providers (keys AES-encrypted)} —
   `orgs.routing_policy`; UsersService get/set + `getRoutingForGateway` (decrypt); `GET/PUT
   /org/routing` (admin) + `POST /v1/routing` (gateway).
3. ✅ **Fallback on 5xx/429/timeout** down the chain; `X-Reins-Provider` header marks who served.
4. ✅ Dashboard **Routing** page (`/dashboard/routing`, Enterprise/opt-in) — enable toggle, providers
   (baseUrl + masked keys), primary select, ordered fallback chips, connect snippet.
5. ✅ Deploy: systemd unit (`aireins-llm-gateway`) + nginx `/aireins/llm` (README) + deploy-script restart/health.
6. ✅ **Usage metering (P1)** — the gateway extracts token usage from each proxied response
   (streaming SSE + non-streaming JSON), computes cost via `pricing.mjs` (overridable table), and
   fire-and-forgets `POST /v1/llm/usage` → a `usage_events` row (`source="gateway"`) that feeds the
   existing Usage dashboard. Endpoint is gateway-only (agent token **+** `AIREINS_GATEWAY_SECRET`)
   so a bare employee token can't forge usage/cost. Pure logic unit-tested (`pricing`, `usage-extract`).

Roadmap (turning the failover proxy into a full **governed inference layer**):
- **P2a ✅ — OpenAI surface:** `/v1/chat/completions` passthrough to `openai`-type providers, with
  failover, usage metering (injects `stream_options.include_usage`), and OpenAI-shaped errors.
  `resolveChain` is format-aware (anthropic vs openai providers). Codex/OpenAI-SDK tools route via
  `OPENAI_BASE_URL=<gateway>/v1`. Routing dashboard gained a provider-type selector + dual snippet.
- **P2b — Bedrock/Vertex signing:** replace the 501 stubs with SigV4 / GCP-OAuth (same-model
  resilience on the Anthropic path); implement SigV4 against AWS's published test vectors.
- **P3a ✅ — budgets:** per-org + per-user monthly USD limits (block or warn), enforced by the
  gateway off the P1 usage feed. The verdict rides on the cached `/v1/routing` response (~30s-eventual),
  so there's no extra per-request round-trip; hard-block → 429 `reins_budget_exceeded`, warn →
  `X-Reins-Budget: over` header. Admin `GET/PUT /org/budget` + `GET /usage/budget-status` + Budgets
  dashboard page (spend-vs-limit bar). `budgetVerdict` is pure; gateway `budgetError` unit-tested.
- **P3b ✅ (core):** per-org **requests/min** rate-limit (`policy.rateLimitPerMin` → 429), **model
  aliases** (`policy.aliases`: friendly name → real model, rewritten in the request body), and a
  **circuit-breaker** on the control-plane fetch (fast-fail + serve last-known policy when Reins is
  down, instead of every request eating the 6s timeout). Pure primitives in `controls.mjs`, unit-tested.
  **Deferred tail:** response/prompt caching (streaming-correctness risk) and cost/latency-optimal
  provider selection (needs latency history; the failover chain already covers resilience).

## Open decisions (lock before building the MVP)
1. **Providers for v1 fallback:** Anthropic API + **Bedrock Claude** + **Vertex Claude** (same-model
   resilience) — agree?
2. **Format v1:** Anthropic Messages only (Claude Code/Cursor), OpenAI later?
3. **Run-as:** new standalone service on `:8093` behind nginx `/aireins/llm` (like the MCP gateway)?
4. **Scope:** Enterprise-only + off by default (opt-in), I assume.
