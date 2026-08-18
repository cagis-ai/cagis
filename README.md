# CAGIS.ai

**Guardrails for AI agents.** Govern every move your AI agents make.

CAGIS.ai is a governance and control plane for AI coding agents — Claude Code, Codex, and any agent
that speaks a pre-tool-use hook. Every risky action an agent takes is evaluated **on the endpoint**
against your organization's policy, prompts and outputs are scanned for secrets and PII, the AI assets
on every machine are inventoried, and token usage and cost are metered per person and per team — all
recorded to an immutable audit trail.

**CAGIS** — where AI intelligence meets governance, security, and cost control:

| | |
|---|---|
| **C** — Cost control | Per-user / per-team token & spend metering, budgets, and an optional LLM proxy. |
| **A** — Agent | First-class support for AI coding agents (Claude Code, Codex, and hosted surfaces). |
| **G** — Governance | Native approval policy (auto-approve / explicit-approval / auto-deny) + full audit. |
| **I** — Intelligence | Behavioral threat detection, DLP, and inventory — insight without slowing the agent down. |
| **S** — Security | 60-rule threat catalog, multi-step chain detection, shell-AST de-obfuscation, secret tokenization. |

The name also evokes *cages*: safe containment and control over AI agents — without unnecessarily
restricting what they can do.

```
Agent wants to run Bash / Write / Edit / WebFetch / MCP call …
        │  (PreToolUse hook — can block, fails CLOSED)
        ▼
   CAGIS gate  ──▶  allow  /  ask (native prompt)  /  deny
        │            └─ risk + behavioral-threat catalog + multi-step chains + DLP, enforced ON-DEVICE
        ▼               (offline it decides locally; online it also consults your org policy — and can
   Agent continues        only ever TIGHTEN the org's answer, never loosen it)
   (or is blocked) — every decision audited locally and server-side
```

---

## What's inside

| Path | What |
|---|---|
| **`plugin/`** | The **endpoint**. A zero-dependency Claude Code plugin (also a Codex adapter) + a compiled, Node-free binary. Runs the PreToolUse **gate**, the **behavioral threat catalog**, PII/secret **DLP** with tokenization, **inventory**, and usage hooks. One-command install. |
| **`platform/apps/api`** | NestJS API (`:8091`) — JWT auth, orgs/users/teams, the **policy engine** (`/v1/policy/evaluate`), DLP policy + forensic tier, the **audit** trail, **inventory**, usage/cost metering + connectors, and the `/v1/*` hook gateway. Sequelize → Postgres. |
| **`platform/apps/web`** | Next.js 14 + Tailwind dashboard (`:8090`) — login, My Agent (token + setup), Team, Policy, DLP, Usage & cost, Inventory, Audit, Hosted governance, multi-tenant admin. |
| **`platform/services/llm-gateway`** | Optional LLM proxy (`:8093`) — meters tokens/cost, enforces budgets, and can route/failover across providers. |
| **`platform/services/mcp-gateway`** | Optional OAuth MCP connector (`:8092`) — extends governance to hosted surfaces (claude.ai, Cowork). |
| **`schema/`** | Versioned JSON Schemas for the normalized governance events (request, decision, DLP finding, threat hit). |
| **`platform/deploy`** | launchd service definitions + the staging deploy script. |

---

## Capabilities

**Security — behavioral threat detection (on-device)**
- **60-rule threat catalog** across recon, execution, impact, privilege, persistence, integrity,
  secrets/credential-access, defense-evasion, C2, lateral movement, and supply-chain — with strong
  macOS coverage (keychain, SIP/Gatekeeper, EDR, LaunchAgents, `diskutil`).
- **Multi-step chain detection** — correlates a session's actions to catch attacks that span calls
  (read a secret → exfiltrate it; disable defenses → exfiltrate; steal creds → move laterally).
- **Shell-AST de-obfuscation** — a linear POSIX tokenizer resolves quoting, `${IFS}`, comments,
  line-continuations, and metacharacter splitting so evasions can't hide an action from the rules.
- **PII/secret DLP** with reversible **tokenization** — a detected secret is swapped for a vault token
  so its value never reaches the model, the logs, or the wire (only `{detector, count}` metadata leaves
  the machine).

**Governance — native approval policy**
- Policy decides **allow** (auto-approved), **ask** (deferred to the agent's own permission prompt — no
  custom dialog), or **deny** (blocked). The gate **fails closed** on any error.
- **Local/offline enforcement**: the endpoint runs the same catalog the server does, so it governs even
  with no connectivity — `critical → deny`, `high → ask`, `medium/low → observe` (audit-only), all
  overridable per-org. Online, the server policy is authoritative and the local layer is defense-in-depth
  that can only *tighten* the decision, never loosen it.
- Every allow/deny/ask is **audited** — locally (metadata only) and server-side (attributed to
  source / session / cwd / user).

**Cost & intelligence**
- Per-user and per-team **token & cost metering** (via telemetry, or precisely via the LLM proxy),
  budgets, adoption analytics, and an **inventory** of the AI assets on each endpoint.

**Reach**
- Claude Code + Codex (via the deny-only adapter), hosted surfaces via the MCP gateway, and a normalized
  event schema so new agents plug in without changing the server.

---

## Prerequisites

- **Endpoint:** nothing — the published binary is self-contained (no Node required). For a source/dev
  install, **Node ≥ 22.6**.
- **Platform:** **Node ≥ 22.6**, **Postgres 14+** (Docker Compose config included), and npm.

---

## Install on an endpoint (the easy path)

**One command** (for non-technical users — no config files, no `settings.json` editing):

```bash
curl -fsSL https://get.cagis.ai/install.sh | sh -s -- --token cagis_YOUR_TOKEN
```

This resolves a runtime (published binary → system Node), installs the governance hooks for Claude Code
(and, with `--codex`, wires the Codex adapter), self-verifies against `/v1/capabilities`, registers the
endpoint, and prints a green **governed** line. Flags: `--url <api-base>`, `--codex`, `--no-codex`,
`--dry-run`. The token can also be supplied via the `CAGIS_INSTALL_TOKEN` environment variable (for MDM).

**Or via the Claude Code plugin marketplace** — run these **one at a time**:

```
/plugin marketplace add dinesh2648/CAGIS-ai
/plugin install cagis@cagis
```

On enable, paste your **token** (`cagis_…`, from the dashboard → **My Agent**) and your **server URL**
(e.g. `https://your-host/cagis/api`), then restart Claude Code. The token is stored in your OS keychain.
See [`plugin/README.md`](plugin/README.md) and [`plugin/ONBOARDING.md`](plugin/ONBOARDING.md).

---

## Run the platform (for operators)

```bash
# 1. Postgres
docker compose up -d                                   # brings up Postgres on :55432

# 2. API  (:8091)
cd platform
cp apps/api/.env.example apps/api/.env                  # set DATABASE_URL, SESSION_SECRET, CAGIS_GATEWAY_SECRET
npm install
npm --workspace @cagis/api run build
npm --workspace @cagis/api run start

# 3. Web  (:8090)
npm --workspace @cagis/web run build
npm --workspace @cagis/web run start
```

Then open the dashboard, create your org, and generate an agent token under **My Agent**.

### Configuration

**Platform** (`platform/apps/api/.env`, see `.env.example`):

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string. |
| `SESSION_SECRET` | JWT signing secret. |
| `CAGIS_GATEWAY_SECRET` | Shared secret the trusted gateways present (`x-cagis-service`) to reach privileged endpoints. |
| `PORT` | API port (default `8091`). |

**Endpoint** — env `CAGIS_*` (highest precedence) → `~/.cagis/config.json` → defaults:

| Variable | Purpose |
|---|---|
| `CAGIS_TOKEN` | The agent token (or `~/.cagis/config.json` `token`). |
| `CAGIS_API_BASE` | Platform API base URL (or config `apiBase`). |
| `CAGIS_POLICY_URL` | Policy-evaluate endpoint (defaults to `<apiBase>/v1/policy/evaluate`). |
| `CAGIS_FAIL_MODE` | Decision when policy is unresolvable — `deny` (default, fail-closed) / `ask` / `allow`. |
| `CAGIS_SOURCE` | Agent source label (`claude-code`, `codex`). |
| `CAGIS_DLP_TOKENIZE` | `0` disables secret tokenization (default on). |

**Offline / on-device policy** — optional `policy.json` (auto-allow/deny lists) and a `threatPolicy`
block (in `~/.cagis/config.json` or `policy.json`) tune local threat enforcement:

```jsonc
{ "threatPolicy": {
    "mode": "enforce",              // or "observe" (audit-only, no blocking)
    "map": { "critical": "deny", "high": "ask", "medium": "observe", "low": "observe" }
} }
```

---

## Deployment

`platform/deploy/` holds launchd service definitions (`com.cagis.api.plist`, `com.cagis.web.plist`) and
`deploy-staging.sh`, which builds the API + web, runs the controller/e2e checks, and (re)loads the
services. `com.cagis.*.service` unit files are provided for the LLM/MCP gateways. See
[`platform/DEPLOY.md`](platform/DEPLOY.md) and [`platform/docs/go-live-checklist.md`](platform/docs/go-live-checklist.md).

To publish the endpoint binary, tag a release (`git tag vX.Y.Z && git push origin vX.Y.Z`) — CI builds
and smoke-tests the binary for each platform and attaches it to the GitHub Release, which `install.sh`
then downloads.

---

## Development

```bash
npm test                    # endpoint + gateway unit suite (node --test)
npm run test:units          # same, explicit
```

The endpoint hooks are zero-dependency Node (built-ins only). The threat catalog is mirrored between the
endpoint (`plugin/hooks/threats.mjs`) and the server (`platform/apps/api/src/dlp/threats.ts`), kept
byte-identical by `scripts/threats-parity.test.mjs`. See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the
full picture.
