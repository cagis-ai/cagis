# Architecture

## What CAGIS is

CAGIS is an org-level **control plane for AI coding agents** — it gives a CISO/admin
visibility into, and control over, what agents (Claude Code first) do on employee
endpoints: human **approval-gating** of risky tool calls, PII/secret **detection with
tokenization**, an **audit** trail, org-wide **policy** pushed to every endpoint, and an
**inventory** of the AI assets running across the fleet.

Two pillars:

1. **Security / governance** (primary) — approval gating, behavioral-threat + prompt-injection +
   MCP-supply-chain detection, DLP, a tamper-evident audit trail, an emergency kill switch, inventory,
   policy enforcement, and hosted-surface (claude.ai / Cowork) governance.
2. **FinOps / productivity** (secondary) — token/cost metering, budgets, provider routing,
   and adoption / ROI analytics.

Cross-cutting: **enterprise identity** (OIDC + SAML SSO), **SIEM/event connectors**, and a live
**compliance crosswalk** (SOC 2, ISO 27001, GDPR, HIPAA, OWASP Agentic, NIST AI RMF, EU AI Act).

## The moving parts

```
 Employee endpoint                          Control plane (per-tenant, org-scoped)
┌───────────────────────────┐              ┌────────────────────────────────────────┐
│ Claude Code + CAGIS plugin │              │ NestJS API  (platform/apps/api, :8091) │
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

The endpoint ships two ways: as zero-dependency Node hooks, and as a single **compiled binary**
(`cagis-bin`, built with `bun --compile`) so a machine can be governed with **no Node installed**.
`plugin/hooks/cagis-bin.mjs` is the sole entrypoint; every governance verb runs as `cagis-bin hook <name>`.

## The gating flow (the core loop)

1. The agent is about to run a tool (Bash / Write / Edit / WebFetch / Task / MCP…). Claude Code
   fires the **PreToolUse** hook (`plugin/hooks/claude-approval-hook-v2.mjs`), which blocks the
   action, scans it locally, and POSTs to `/v1/policy/evaluate` with the employee's agent token.
2. The **server policy engine** decides, first match wins: **rule** (tool/subject regex + max-risk) →
   **risk-based auto-decision** → **default effect**. A matched **behavioral threat** can raise the
   effective risk (never lower it). Result is `allow` / `deny` / `ask`.
3. The endpoint **also enforces on-device** (see below): it runs the same behavioral-threat catalog
   locally, so it governs even offline. The local verdict can only ever **tighten** the server's
   answer — never loosen it. Offline it *is* the decision; online it is defense-in-depth against a
   stale or permissive server.
4. `allow` / `deny` return immediately. An `ask` defers to the agent's own native permission prompt
   (`deny` / `allow` are still enforced by the hook regardless). The gate **fails closed** — any error
   ends in a decision (default `deny`), because a crashed hook is treated as *allow* by Claude Code.
5. The decision returns to the hook, which allows or blocks the tool call. **Every** decision is
   persisted as an **audit** record — locally (metadata only) and server-side.

## Behavioral threat detection

Beyond risk labels, the gate runs a **60-rule behavioral threat catalog** (`plugin/hooks/threats.mjs`,
mirrored to the server as `threats.ts`, kept byte-identical by `scripts/threats-parity.test.mjs`)
against every action's subject:

- **Single-call rules** across recon, execution, impact, privilege, persistence, integrity,
  credential-access, defense-evasion, C2, lateral movement, and supply-chain — each a bounded,
  ReDoS-disciplined regex, severity-tiered (`critical → deny`, `high → ask`, `medium/low → observe`,
  all overridable per-org via a `threatPolicy` map).
- **Multi-step chains** (`plugin/hooks/chains.mjs`) — an endpoint-stateful, coarse-tagged session trail
  catches attacks spanning calls (secret-read → egress; disable-defenses → egress; secret-read →
  lateral). A chain only tightens a decision.
- **Shell-AST de-obfuscation** (`plugin/hooks/shell-ast.mjs`) — a linear POSIX tokenizer resolves
  quoting, `${IFS}`, comments, line-continuations, and `&`/`;`/`|` metacharacter splitting; the catalog
  scans the raw, regex-normalized, and parser-canonical views so evasions can't hide an action.

On-device enforcement means detection is always as fresh as the installed binary, decoupled from the
server's deploy cadence.

## Prompt-injection & MCP supply-chain detection

- **Injection / jailbreak** (`plugin/hooks/injection.mjs` ↔ `injection.ts`, byte-identical): a
  ReDoS-safe rule catalog scans the **UserPromptSubmit** prompt and, on **PostToolUse**, the tool
  *output* — the latter catching *indirect* injection (an instruction smuggled into fetched web
  content / a file). Output injection never blocks; it appends an "untrusted DATA, don't obey" note.
  Prompt injection is report-only by default (the user is trusted), hard-block opt-in via
  `CAGIS_INJECTION_BLOCK=1`. Both surface as `SecurityFinding`s and fire an `injection.detected` event.
- **MCP supply-chain** (`platform/apps/api/src/security/mcp-threats.ts`): when an endpoint reports its
  MCP servers to `/v1/inventory`, the server checks each for tool-name **typosquatting** (edit
  distance), definition **drift** vs the last-seen hash, hidden-instruction / **tool-poisoning**, and
  insecure transport — emitting `mcp.threat_detected` findings with a worst-risk score.

## DLP: detect + tokenize, metadata-only

Detectors live in `plugin/hooks/detectors.mjs` on the endpoint and are mirrored by
`platform/apps/api/src/dlp/detectors.ts` on the server — the two are kept identical by
`scripts/detectors-parity.test.mjs`. They match PII (email / phone / SSN / credit-card) and
secrets (keys / tokens / assignment-style values), plus admin-defined custom detectors.

- **UserPromptSubmit** scans the prompt (secret → block; PII → log).
- **PostToolUse** scans tool output and applies the per-detector action
  (`allow | log | mask | redact | tokenize | block`), rewriting the tool's own response shape
  (`updatedToolOutput` for built-in tools, Claude Code ≥ 2.1.121; `updatedMCPToolOutput` for MCP tools —
  limits in DLP.md). Secrets are swapped for a stable,
  reversible token (`CGS_<sha256[:10]>`); the real value is stashed in a local session **vault**
  (`~/.cagis/vault/`, mode 0600) and re-injected only when a subsequent action is **approved**.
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
the dashboard — the CISO's fleet-wide view of what AI is running where. Endpoints also content-hash
file-backed skill/agent assets, so a change underfoot raises an **asset-integrity drift** finding.

## Tamper-evident audit + SIEM streaming

Every governance decision is an audit record, but the server audit is more than a log:

- **HMAC-keyed hash chain** — each org's `approvals` rows carry `seq` / `prevHash` / `rowHash`
  (HMAC-SHA256 keyed with `SESSION_SECRET`) plus a `chain_heads` anchor, so a DB-only actor can't
  forge or silently rewrite history. `GET /approvals/verify` walks the chain and reports mutation,
  reorder, interior-delete, or tail-truncation.
- **Signed out-of-band checkpoints** (`checkpointSig` over org|seq|head|ts) stream to the SIEM every N
  decisions (and via an admin endpoint) — so even a `SESSION_SECRET`-holding rewrite, or a full erase
  of the table, is detectable against the copy the SIEM already holds.
- **SIEM / event connectors** (`platform/apps/api/src/webhooks`): the event trail (blocked/flagged, PII
  & injection detections, the full `decision.logged` trail, `audit.checkpoint`) streams to Splunk HEC,
  Datadog, Microsoft Sentinel, Elasticsearch, syslog (TCP/TLS), or a generic HMAC-signed webhook — each
  SSRF-guarded, vendor credentials AES-encrypted at rest, with a per-endpoint circuit breaker.

## Fleet controls & compliance

- **Emergency kill switch** (`Org.killSwitch`) — armed by an org admin, `policy.evaluate` short-circuits
  to deny org-wide and `/v1/permissions` injects a deny-lock, until disarmed (each toggle audited).
- **Compliance crosswalk** (`/compliance/coverage`) — controls mapped to SOC 2, ISO 27001, GDPR, HIPAA,
  OWASP Agentic Top 10, NIST AI RMF, and the EU AI Act, each backed by live enforcement evidence.

## Data + auth

- **Postgres** via Sequelize; the API runs `synchronize:false` in production (schema from the
  migrations / DB dump; a fresh DB can be bootstrapped once with `DB_SYNC=1`).
- Three sign-in paths, all issuing the same org-scoped **dashboard JWT**: password, **OIDC SSO**
  (auth-code + PKCE), and **SAML 2.0** (SP-initiated) — SSO paths JIT-provision a member gated by an
  allowed-email-domain list. The `/v1/*` hook gateway authenticates with a per-employee **agent token**.
  All data is **org-scoped**; RBAC distinguishes super-admin / tenant-admin / member.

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
