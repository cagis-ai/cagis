# Reins 🪢

**Security · Governance · Cost control plane for AI coding agents.** Keep the reins on
Claude Code (and Cursor, Codex, …): every risky tool call is evaluated against your org's
**policy** (allow / deny / ask), prompts and outputs are **DLP-scanned** for secrets and PII,
the AI assets on every endpoint are **inventoried**, and token usage and cost are **metered**
per person and per team — all logged to the Audit trail.

```
Agent wants to run Bash/Write/Edit/…
        │  (PreToolUse hook — blocks)
        ▼
   Reins policy engine ──▶ allow / deny / ask   (risk + behavioral-threat + DLP aware)
        │
        ▼
   Agent continues (or is blocked) — every decision logged to the Audit trail
```

---

## What's inside

| Path | What |
|---|---|
| **`platform/apps/api`** | NestJS API (`:8091`) — auth (JWT), orgs/users/teams, **policy engine** (rules + risk-based auto-decisions + behavioral-threat catalog), **DLP** policy + forensic tier, **audit** trail, **inventory**, usage/cost metering + connectors, and the `/v1/*` hook gateway. Sequelize → Postgres. |
| **`platform/apps/web`** | Next.js + Tailwind/shadcn dashboard (`:8090`) — login, My Agent (token + setup), Team, Policy, PII/DLP, Usage & cost, Inventory, Audit, Hosted governance, Tenants (multi-tenant). |
| **`plugin/`** | **Claude Code plugin** — one-command install of the governance hooks (policy gate + DLP scan + inventory). Prompts for your token (keychain); no `settings.json` editing. `plugin/hooks/` is the single source for the zero-dep hook scripts (also served by the API `/download` endpoint for legacy setup). |
| **`platform/deploy`**, **`platform/CUTOVER.md`** | launchd agents + the cutover runbook. |
| `PHASE0.md` | Notes on the retired **v1 lean prototype** (raw Node/HTTP broker), since removed; the product is `platform/`. |

## Onboarding (the easy path — for non-technical users)

1. Open the dashboard → **My Agent** → **Generate token** (copy the `aia_…` value).
2. In Claude Code, run these **one at a time** (pasting both at once fails — the first command
   swallows the second):
   ```
   /plugin marketplace add dinesh2648/AIReins
   /plugin install aireins@aireins
   ```
3. When prompted (on enable), paste your **token** + **server URL**
   (e.g. `https://test-hrms.setupinsaudi.com/aireins/api`) and restart Claude Code. Done.

That installs the policy gate + DLP scan + inventory hooks, with the token stored in
your OS keychain. (See [`plugin/README.md`](plugin/README.md).)

## Run the platform (for operators)

```bash
# 1. Postgres (Docker)
docker compose up -d            # or your own Postgres on :55432

# 2. API
cd platform
cp apps/api/.env.example apps/api/.env   # fill DATABASE_URL, SESSION_SECRET
npm install
npm --workspace @aireins/api run build && npm --workspace @aireins/api run start   # :8091

# 3. Web
npm --workspace @aireins/web run build && npm --workspace @aireins/web run start   # :8090
```

For a durable, start-at-login setup (launchd) + retiring the prototype, see
[`platform/CUTOVER.md`](platform/CUTOVER.md).

## Policy model

Decisions resolve in this order (first match wins):

1. **Rules** — tool/subject regex + max-risk → allow / deny / ask.
2. **Risk-based auto-decision** — Low / Medium / High → auto-approve / ask / auto-deny.
   A matched **behavioral threat** (reverse shell, `rm -rf /`, cloud-metadata SSRF, …) can only
   raise the effective risk, never lower it.
3. **Default** — the org's fallback effect.

An `ask` decision defers to the agent's own native permission prompt. Everything is configured
per-tenant in the dashboard and logged to the Audit trail.

## Security

- Secrets (DB creds, `SESSION_SECRET`, agent tokens, connector/provider keys) live only in
  `.env` files, the OS keychain, or AES-encrypted at rest — **never committed** (see `.gitignore`).
- The API binds `127.0.0.1`; agent tokens are sha256-hashed at rest; passwords use scrypt.
- Endpoint DLP is metadata-only: matched secret/PII values never leave the machine — the server
  receives `{detector, count}` findings, not content.

## Extending

- **New detector** — add a DLP detector; endpoint (`plugin/hooks/detectors.mjs`) and server
  (`platform/apps/api/src/dlp/detectors.ts`) are kept in parity by the detectors-parity test.
- **New agent** (Cursor/Codex/headless): anything that can run a PreToolUse hook or call
  an MCP server can POST to `/v1/policy/evaluate` with an agent token.

Built by **Dinesh Kandakatla**.
