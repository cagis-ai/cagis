# Architecture

## What Reins is

Reins is an org-level **control plane for AI coding agents** — it gives a CISO/admin
visibility into, and control over, what agents (Claude Code first) do on employee
endpoints: human **approval-gating** of risky tool calls, PII/secret **detection with
tokenization**, an **audit** trail, org-wide **policy** pushed to every endpoint, and an
**inventory** of the AI assets running across the fleet. AstroLabs is the first pilot tenant.

Two pillars:

1. **Security / governance** (primary) — approval gating, DLP, audit, inventory, policy
   enforcement, and hosted-surface (claude.ai / Cowork) governance.
2. **FinOps / productivity** (secondary) — token/cost metering, budgets, provider routing,
   and adoption / ROI analytics.

## The moving parts

```
 Employee endpoint                          Control plane (per-tenant, org-scoped)
┌───────────────────────────┐              ┌────────────────────────────────────────┐
│ Claude Code + Reins plugin │              │ NestJS API  (platform/apps/api, :8091) │
│ (plugin/hooks/, zero-dep)  │   HTTPS      │  • policy engine (rule→risk→default)    │
│  • PreToolUse    → gate    │ ──/v1/*────▶ │  • audit trail (every decision)         │
│  • UserPromptSubmit → DLP  │ agent token  │  • DLP policy + forensic tier           │
│  • PostToolUse → DLP/token │              │  • inventory (devices + AI assets)      │
│  • SessionStart → inventory│              │  • usage / metering + connectors        │
│     + policy / caps sync   │              └──────┬─────────────────────────────────┘
└───────────────────────────┘                     │
                                            Next.js dashboard
                                            (apps/web, :8090)
```

Optional per-tenant data-plane services:

- **LLM gateway** (`platform/services/llm-gateway`) — a resilience + cost-metering proxy in
  front of the model API (provider routing/failover, budgets, authoritative usage records).
- **MCP gateway** (`platform/services/mcp-gateway`) — a remote MCP connector that governs
  **hosted surfaces** (claude.ai / Cowork) which have no local hook, gating their tool calls
  through the same org policy.

## The gating flow (the core loop)

1. The agent is about to run a tool (Bash / Write / Edit / WebFetch / Task / MCP…). Claude Code
   fires the **PreToolUse** hook (`plugin/hooks/claude-approval-hook-v2.mjs`), which blocks the
   action and POSTs to `/v1/policy/evaluate` with the employee's agent token.
2. The **policy engine** decides, first match wins: **rule** (tool/subject regex + max-risk) →
   **risk-based auto-decision** (low / medium / high) → **default effect**. A matched
   **behavioral threat** can raise the effective risk (never lower it). Result is
   `allow` / `deny` / `ask`.
3. `allow` / `deny` return immediately. An `ask` defers to the agent's own native permission
   prompt (`deny` / `allow` are still enforced by the hook regardless).
4. The decision returns to the hook, which allows or blocks the tool call. **Every** decision is
   persisted as an **audit** record.

## DLP: detect + tokenize, metadata-only

Detectors live in `plugin/hooks/detectors.mjs` on the endpoint and are mirrored by
`platform/apps/api/src/dlp/detectors.ts` on the server — the two are kept identical by
`scripts/detectors-parity.test.mjs`. They match PII (email / phone / SSN / credit-card) and
secrets (keys / tokens / assignment-style values), plus admin-defined custom detectors.

- **UserPromptSubmit** scans the prompt (secret → block; PII → log).
- **PostToolUse** scans tool output and applies the per-detector action
  (`allow | log | mask | redact | tokenize | block`). Secrets are swapped for a stable,
  reversible token (`RNS_<sha256[:10]>`); the real value is stashed in a local session **vault**
  (`~/.aireins/vault/`, mode 0600) and re-injected only when a subsequent action is **approved**.
  The vault is wiped at SessionEnd.
- The server only ever receives **metadata** (`{detector, count}`) — matched values never leave
  the machine. An optional **forensic tier** retains redacted + encrypted bodies for review when
  the tenant enables it.

## Org-wide policy enforcement

Policy is defined per-tenant (rules, risk policy, default effect, behavioral-threat mode,
DLP actions, capabilities) and **pushed to every endpoint**. On **SessionStart** the hook
pulls the tenant's DLP policy, capabilities, and Claude Code permission rules: the permission
rules are merged into each machine's `~/.claude/settings.json` (so governance works in both the
CLI and the desktop app), and the rest are cached for the hooks to read. MDM
(`platform/deploy/managed-settings.template.json`) can enforce the managed settings so the
governance can't simply be switched off. Endpoints keep an offline fallback
(`plugin/hooks/policy.json`).

## Inventory

The SessionStart hook also reports the machine and the AI assets on it (agents, skills, hooks,
MCP servers, plugins) to `/v1/inventory` → `Device` / `Asset` rows, risk-scored and surfaced in
the dashboard — the CISO's fleet-wide view of what AI is running where.

## Data + auth

- **Postgres** via Sequelize; the API runs `synchronize:false` (schema comes from the
  migrations / DB dump, never auto-created).
- Two auth surfaces: a **dashboard JWT** (the admin / user web UI) and a per-employee
  **agent token** (the `/v1/*` hook gateway). All data is **org-scoped**; RBAC distinguishes
  super-admin / tenant-admin / member.

## Hosted surfaces

claude.ai / Chat / Cowork have no local hook. They're governed two ways: **detective** —
Compliance + Analytics ingestion (activity, cost, DLP scan, audit) — and **preventive** — the
**MCP gateway** (`platform/services/mcp-gateway`), a remote connector that runs org policy on
each MCP-routed tool call. Built-in tools (web search, code execution) remain observe-only there.
See `platform/docs/hosted-surface-governance.md`.

## Extending

- **New agent harness** (Codex / Cursor / OpenCode / headless SDK): anything that can run a
  pre-execution hook or an MCP callback can POST to `/v1/policy/evaluate` with an agent token
  and reuse the whole pipeline.
- **New detector**: add a DLP detector on both the endpoint (`plugin/hooks/detectors.mjs`) and
  the server (`platform/apps/api/src/dlp/detectors.ts`) — kept in parity by the detectors-parity test.

Built by **Dinesh Kandakatla**.
