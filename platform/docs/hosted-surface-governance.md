# CAGIS governance for claude.ai / Chat / Cowork (hosted surfaces)

Status: **design + MVP** (branch `feat/hosted-surface-governance`). The Claude Code surfaces
(CLI / desktop Code tab / IDE) already have **full preventive** governance via CAGIS hooks. This
doc covers extending governance to the **hosted** surfaces — claude.ai (web), the desktop **Chat**
tab, and **Cowork** — which have **no client-side hook/plugin extension point**.

## The hard platform boundary (verified 2026-06-23)

These surfaces are Anthropic-hosted; you cannot register a PreToolUse hook or run a local script,
so the real-time **native approval prompt** we rely on in Claude Code is impossible there. What IS available:

| Capability | claude.ai / Chat / Cowork |
|---|---|
| Client hook to intercept any tool call | ❌ none |
| Gate **built-in** tools (web search, code-exec, file handling, artifacts) | ❌ not possible at any layer below Anthropic |
| Custom **remote MCP connectors** (Team/Enterprise) | ✅ org admin → Connectors → Add custom connector (OAuth, must be publicly reachable) |
| **Block** an MCP tool call synchronously until the gate returns allow/deny | ⚠️ yes, but bounded by a tool-call timeout |
| Per-user identity for policy | ✅ via OAuth token the connector receives |
| Activity/usage visibility | ✅ Compliance API + Analytics API (Enterprise) |

### The timeout constraint (drives the whole Layer-2 design)
Remote MCP tool calls are time-boxed: **~60s on claude.ai web**, **~4 min on Cowork/Desktop**
(both undocumented hard walls; progress notifications do NOT extend them). So the gateway must
return its policy decision **within that window** — it can't hold the call open waiting on a human.
This fits CAGIS's native-only model: the gateway resolves each call to **allow** or **deny** and
returns immediately. There is no interactive server-side approval flow — hosted surfaces expose no
native permission prompt for the gate to defer to, so an `ask` verdict **fails closed** (treated as
`deny`). The gate is fail-closed throughout: an unreachable or erroring policy service also denies.

## The model: detective everywhere + preventive on MCP-routed tools

| Layer | Mechanism | Surfaces | Status |
|---|---|---|---|
| **1. Detective / visibility** | Compliance API (conversations/actions → DLP scan, audit, alert) + Analytics API (usage/cost/adoption) | claude.ai / Chat / Cowork | **mostly built** (pollers exist) — needs a dedicated dashboard view |
| **2. Preventive (MCP-routed tools)** | CAGIS **remote MCP gateway** connector → per-call policy decision (allow / deny; `ask` fails closed) | claude.ai / Chat / Cowork | **MVP this branch** (`platform/services/mcp-gateway`) |
| **3. Admin policy** | Enterprise admin: allowed connectors, retention, SSO/SCIM | org-wide | Anthropic-native (out of scope) |

**Honest positioning:** Claude Code = *preventive* control plane (gate every side-effecting tool
in real time). Hosted surfaces = *governance via visibility* (Compliance/Analytics) **plus**
*preventive only for tools that flow through the CAGIS MCP gateway*. We must NOT promise a
per-action native approval prompt on claude.ai — only Claude Code can do that.

## Layer 1 — Hosted-surface governance dashboard

Surface the data the Compliance + Analytics pollers already ingest, filtered to hosted sources:
- **DLP findings** from compliance events (secrets/PII detected in claude.ai/Chat conversations).
- **Activity** (per-user prompts/actions) + **cost/adoption** from Enterprise Analytics.
- **Alerts** on high-severity DLP hits.
Detective controls — monitor, audit, alert. New page: `app/dashboard/hosted-governance`.
Gated to Enterprise plan (the Compliance/Analytics connectors are Enterprise-only).

## Layer 2 — CAGIS MCP gateway (remote connector)

A publicly-reachable **remote MCP server** (Streamable HTTP + OAuth) an org adds as a custom
connector in claude.ai/Cowork. For each tool call it:
1. Authenticates the caller (OAuth token → user/org), via the same agent-token/identity model.
2. Runs the org **policy** (`/v1/policy/evaluate`) on the tool + args.
3. `allow` → forward to the real tool / return; `deny` → refuse; `ask` → **fail closed** (refuse):
   hosted surfaces have no native permission prompt for the gate to defer to, so `ask` is treated as
   `deny`. An unreachable or erroring policy service also denies.
4. Records the call for audit/DLP regardless.

**Coverage:** only tools the gateway exposes (the org's sensitive operations / proxied MCP
tools). Built-in Claude tools remain ungateable on hosted surfaces — observe via Layer 1.

`platform/services/mcp-gateway/server.mjs`: zero-dep Node Streamable-HTTP MCP server implementing
`initialize` / `tools/list` / `tools/call`. Two ways to expose gated tools, sharing one gate:
- **Inline tools** (`INLINE_TOOLS` registry) — the recommended path for tools **you** own: define a
  tool + handler; gating runs automatically and your handler executes only after it passes. No proxy.
- **Upstream-proxy mode** (`CAGIS_UPSTREAM_CMD`) — for MCP servers you DON'T control: spawns a real
  stdio upstream, re-exposes its tools, gates each call before forwarding; `deny`/timeout never
  reaches the upstream.
Production follow-ups: full OAuth consent flow, SSE streaming, and HTTP-upstream + per-user
upstream auth.

## Build plan / status
- [x] Verify MCP connector + timeout + identity constraints (2026-06-23).
- [x] Design doc (this file).
- [x] Layer 2 MCP gateway **MVP** (gated tool + approval call, runnable).
- [x] Layer 2 **upstream-MCP proxy** — wrap a real stdio upstream, gate + forward each of its tools.
- [x] Layer 1 hosted-surface governance **dashboard** (view over Compliance/Analytics).
- [x] Layer 2 **OAuth 2.1** — 401+WWW-Authenticate, PRM/AS metadata, DCR, PKCE authorize/token; the
      user pastes their agent token on the login page (per-user gating).
- [x] Layer 2 **OAuth hardening** — **opaque** access tokens (`AES-GCM(agent token)`, claude.ai never
      holds the raw token; bad token → 401 → re-auth) + **DCR/redirect restriction** to claude.ai/Anthropic.
- [ ] Layer 2 remaining: persistent token/code store (in-memory today), SSE, HTTP-upstream
      + per-user upstream auth.
