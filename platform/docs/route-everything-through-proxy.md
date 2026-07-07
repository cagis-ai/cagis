# Route everything through the Reins LLM gateway — enforcement runbook

**Goal:** make the Reins LLM gateway the *only* path from a developer's agent to a model provider,
so every token, cost, and (optionally) request/response is captured and governed — with no
honor-system bypass. This is the prerequisite for trustworthy per-user/per-team cost and value
analytics: gateway-metered rows carry real `cost_usd` and the agent-token identity, whereas the
client-side OTLP feed is estimated and unpriced.

> Capture is now lossless on the gateway side (durable spool + idempotency — see
> [§6](#6-metering-durability-already-built)). This runbook covers the *routing/enforcement* half.

---

## 1. The core principle: enforce with key custody, not policy

You cannot make routing mandatory by asking nicely. Two levers, used together, make bypass
impossible rather than discouraged:

1. **Key custody — developers never hold a real provider key.** The gateway holds the org's
   provider keys (AES-encrypted at rest in `orgs.routing_policy.providers[].keyEnc`, decrypted only
   inside `getRoutingForGateway`). Each employee gets a **Reins agent token**, which is useless
   against `api.anthropic.com` directly — it's only accepted by the gateway, which swaps in the real
   key. If no human ever possesses a provider key, the gateway is the only way to reach the model.
2. **Egress lock — the network blocks direct provider calls.** Even with no key, a determined user
   could paste their own personal key. Close that by allowlisting only the gateway host at the
   network edge and blocking `api.anthropic.com` / `api.openai.com` egress (see [§4](#4-network-egress-lock)).

Key custody alone stops ~95% of accidental bypass; add the egress lock for hard enforcement in
regulated environments.

---

## 2. What can and cannot be routed (be honest about the boundary)

```
  API / CLI / IDE / SDK / CI traffic                 Hosted web surfaces
  (Claude Code, Cursor-via-API, scripts)             (claude.ai, Claude Desktop, Chat, Cowork)
            │                                                    │
            │  ANTHROPIC_BASE_URL → gateway                      │  talks to Anthropic directly over
            ▼                                                    ▼  Anthropic's own auth — CANNOT be
   ┌──────────────────────┐                          ┌───────────────────────────────┐
   │  Reins LLM gateway    │  ── usage_events ──▶      │  Anthropic Admin / Enterprise │
   │  (proxy, meters here) │     source='gateway'      │  Analytics APIs (pollers)     │
   └──────────────────────┘                          └───────────────────────────────┘
            │                                                    │
            ▼                                                    ▼  cc_analytics_days,
      real cost + identity                              user_activity_days (per-user tokens/cost)
```

- **Routable through the proxy:** anything where you control the base URL — Claude Code, IDE
  extensions, SDK/API apps, shell scripts, CI jobs. These are metered authoritatively in
  `usage_events` (`source='gateway'`).
- **NOT routable through the proxy:** claude.ai web, Claude Desktop, Chat, Cowork. They reach
  Anthropic directly. **Do not claim the LLM proxy sees them.** Coverage for these comes from the
  **Admin/Enterprise Analytics pollers** (already built — `cc_analytics_days`, `user_activity_days`)
  and the **MCP gateway** for their tool calls.

"Everything" = **proxy for API/CLI/IDE + Admin-API pollers for hosted web.**

---

## 3. Per-surface configuration

### Claude Code
Point the model API at the gateway; use the employee's Reins agent token as the API key.

```bash
# Anthropic dialect (default for Claude Code)
export ANTHROPIC_BASE_URL="https://<reins-host>/aireins/llm"
export ANTHROPIC_API_KEY="<reins-agent-token>"        # gateway swaps in the real provider key
# OpenAI-dialect tools instead:
export OPENAI_BASE_URL="https://<reins-host>/aireins/llm"
export OPENAI_API_KEY="<reins-agent-token>"
```

Push these via MDM (Jamf/Intune) as a managed shell profile so they can't be casually unset, or ship
them through the Reins plugin's config so every managed machine gets them on install.

### IDE extensions / SDK apps / scripts / CI
Same idea — set the provider base-URL env var (or the SDK `baseURL` option) to
`https://<reins-host>/aireins/llm` and use the agent token. For CI, inject the token as a masked
secret scoped to the job.

### Verify a surface is routed
```bash
curl -s https://<reins-host>/aireins/llm/healthz            # → ok
# A proxied response carries the gateway's provenance header:
#   x-reins-provider: <provider name>
```

---

## 4. Network egress lock (hard enforcement)

Pick the layer you already operate:

- **Corporate egress proxy / SASE (Zscaler, Netskope, etc.):** allow `*.anthropic.com` /
  `api.openai.com` **only** from the gateway's source identity; block for everyone else. Allow the
  gateway host for all developers.
- **Cloud (dev in VPC / VDI / Codespaces):** security-group / NACL egress rule permitting
  443 to the gateway only; deny direct provider egress. Route provider calls out from the gateway's
  subnet with a NAT allowlist.
- **Endpoint (managed laptops):** MDM network filter / firewall profile blocking direct provider
  domains, allowing the gateway.
- **DNS:** sinkhole `api.anthropic.com` / `api.openai.com` to the gateway (last resort — TLS SNI/cert
  pinning in some clients will break; prefer L4/L7 allowlisting).

**Fail-open vs fail-closed tradeoff:** if you hard-block direct egress and the gateway is down,
developers are blocked. Mitigate with (a) gateway HA / multiple replicas, and (b) the policy circuit
breaker already in the gateway, which serves a recently-cached routing policy when the control plane
blips (`getPolicy` → `policyBreaker`). Decide per-org whether a gateway outage should hard-block
(regulated) or fall back to direct (velocity) — the latter reopens the bypass, so pair it with the
reconciliation check below.

---

## 5. Detect bypass (defense in depth)

Even with egress locked, reconcile the two feeds to catch gaps:

- **Gateway vs Admin API delta.** For a given user/day, compare tokens in `usage_events`
  (`source='gateway'`) against the Admin-API-sourced `cc_analytics_days` / `user_activity_days`. If
  the Admin API shows materially more Claude Code tokens than the gateway metered, that user's CLI
  traffic is **not** flowing through the proxy (or is going to hosted web) — investigate or
  re-provision their config.
- **OTLP-without-gateway.** Rows with `source='otel'` and no matching `source='gateway'` row for the
  same session indicate a client reporting telemetry but sending model calls direct.
- **`reins_routing_disabled` / `reins_unavailable` spikes** in gateway logs → clients hitting the
  gateway while it can't serve policy; they may be falling back to direct.

---

## 6. Metering durability (already built)

So that "route everything" doesn't just move the loss from *not captured* to *captured then
dropped*, the gateway now guarantees delivery:

- **Idempotency:** every proxied call gets a stable `dedupe_key` (provider `request-id` when
  present, else a per-call UUID). The API inserts against a **partial unique index**
  `usage_events(org_id, dedupe_key)`, so a re-sent record is ignored, never double-counted.
- **Durable spool:** if the usage POST to `/v1/llm/usage` fails (control plane blip), the record is
  queued and retried with backoff (`platform/services/llm-gateway/spool.mjs`), and flushed to a
  `0600` file on graceful shutdown / reloaded on start — so a deploy or restart doesn't drop billing
  data.
- **Every call metered once**, including outcomes that used to vanish: `partial` (client
  disconnected or upstream errored mid-stream — partial tokens still recorded), and `error`
  (terminal provider error / all-providers-failed — recorded with tokens 0 for reliability
  analytics). See `meta.outcome` / `meta.status` / `meta.attempts` on the row.

**Ops knobs (gateway env):**

| Var | Default | Purpose |
|-----|---------|---------|
| `AIREINS_LLM_SPOOL_DIR` | OS temp | where the spool file is flushed on exit |
| `AIREINS_LLM_SPOOL_PERSIST` | off | `1` = write-through on every enqueue (stronger durability; agent tokens land on disk `0600` between retries) |
| `AIREINS_LLM_SPOOL_DRAIN_MS` | `10000` | retry cadence |
| `AIREINS_LLM_SPOOL_MAX` | `10000` | max queued records before oldest are dropped (logged) |
| `AIREINS_LLM_SPOOL_MAX_TRIES` | `500` | drop a poison record after this many failed deliveries |

> Residual loss window (default tier): a hard crash (SIGKILL/OOM) with in-flight spooled records
> **and** a simultaneously-down control plane. Set `AIREINS_LLM_SPOOL_PERSIST=1` to close it.

---

## 7. Rollout checklist (staged)

1. **Provision** provider keys into each org's routing policy (encrypted); issue per-employee agent
   tokens. Confirm developers do **not** have raw provider keys.
2. **Opt-in:** point a pilot team's Claude Code at the gateway (§3). Confirm `usage_events`
   (`source='gateway'`) rows appear with real cost and correct `user_email`.
3. **Default:** MDM-push the base-URL env to all managed machines / bake into the Reins plugin.
4. **Reconcile:** run the §5 gateway-vs-Admin-API delta for a week; drive it to ~0 for API/CLI
   traffic (hosted-web delta is expected and covered by pollers).
5. **Enforce:** enable the §4 egress lock. Decide fail-open vs fail-closed per org; ensure gateway HA
   first if fail-closed.
6. **Monitor:** alert on `reins_all_providers_failed`, spool depth (persisted spool file growing),
   and reconciliation delta regressions.

**Rollback:** unset the base-URL env (clients go direct) and/or set the org's
`routing_policy.enabled = false` (the gateway returns `reins_routing_disabled` telling clients to
call the provider directly). Egress lock is the last thing on, first thing off.
