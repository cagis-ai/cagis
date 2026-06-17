# Reins 🪢

**Human-in-the-loop approval & oversight for AI coding agents.** Keep the reins on
Claude Code (and Cursor, Codex, …): risky actions pause for your **approval**, your
agent can **ask you questions**, and everything is governed by your org's **policy** —
answered at your desk or from anywhere on **Slack**.

```
Agent wants to run Bash/Write/Edit/…
        │  (PreToolUse hook — blocks)
        ▼
   Reins policy ──▶ auto-approve / auto-deny / ask
        │ (ask)
        ▼
   🖥️  desktop dialog  ──(no answer / away)──▶  📱 Slack DM: Approve / Deny
        │                                              │
        └──────────────── decision ◀───────────────────┘
        ▼
   Agent continues (or is blocked) — every decision logged to the Audit trail
```

The agent can also call **`ask_human`** (MCP tool) to ask a free-form question and get
your typed answer back — same desk-then-Slack path.

---

## What's inside

| Path | What |
|---|---|
| **`platform/apps/api`** | NestJS API (`:8091`) — auth (JWT), orgs/users, **policy engine** (rules + risk-based auto-decisions + on-timeout), channels, approvals, the `/v1/*` hook gateway, the Slack delivery engine, `ask_human`, and Slack onboarding. Sequelize → Postgres. |
| **`platform/apps/web`** | Next.js + Tailwind/shadcn dashboard (`:8090`) — login, My Agent (token + setup), Team, Policy, Integrations, Audit, Tenants (multi-tenant). |
| **`plugin/`** | **Claude Code plugin** — one-command install of the approval hook + `ask_human` MCP + notifications. Prompts for your token (keychain); no `settings.json` editing. |
| **`hooks/`** | Standalone scripts (zero-dep): `claude-approval-hook-v2.mjs`, `aireins-ask-mcp.mjs`, `claude-notify-hook.mjs`. |
| **`platform/deploy`**, **`platform/CUTOVER.md`** | launchd agents + the cutover runbook. |
| `src/`, `PHASE0.md` | The retired **v1 lean prototype** (raw Node/HTTP broker) — kept for reference; the product is `platform/`. |

## Onboarding (the easy path — for non-technical users)

1. Open the dashboard → **My Agent** → **Generate token** (copy the `aia_…` value).
2. In Claude Code, run these **one at a time** (pasting both at once fails — the first command
   swallows the second):
   ```
   /plugin marketplace add dinesh2648/AIReins
   /plugin install aireins@aireins
   ```
3. When prompted (on enable), paste your **token** + **server URL**
   (e.g. `https://test-hrms.setupinsaudi.com/aireins/api`), set your **Slack member ID** on
   My Agent, and restart Claude Code. Done.

That installs the approval gate **and** the `ask_human` tool, with the token stored in
your OS keychain. (See [`plugin/README.md`](plugin/README.md).)

## Run the platform (for operators)

```bash
# 1. Postgres (Docker)
docker compose up -d            # or your own Postgres on :55432

# 2. API
cd platform
cp apps/api/.env.example apps/api/.env   # fill DATABASE_URL, SESSION_SECRET, HOOKS_DIR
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
3. **Default** — the org's fallback effect.

If nobody answers in time, the **on-timeout** setting decides (default: deny — fail-safe).
Everything is configured per-tenant in the dashboard and logged to the Audit trail.

## Security

- Secrets (Slack tokens, DB creds, `SESSION_SECRET`, agent tokens) live only in
  `.env` files and the OS keychain — **never committed** (see `.gitignore`).
- The API binds `127.0.0.1`; agent tokens are sha256-hashed at rest; passwords use scrypt.
- Slack uses Socket Mode (outbound WS) — no public URL required.

## Extending

- **New channel** (Teams/Telegram): add a delivery path alongside the Slack dispatcher.
- **New agent** (Cursor/Codex/headless): anything that can run a PreToolUse hook or call
  an MCP server can POST to `/v1/policy/evaluate` + `/v1/approvals` with an agent token.

Built by **Dinesh Kandakatla**.
