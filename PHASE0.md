# Phase 0 — hosted multi-employee pilot

Turns the personal broker into a multi-user service for **one org** (AstroLabs).
You (admin) + teammates each have an account, a personal agent token, and your
own Slack DM target. Every approval is persisted as an audit log.

## What's new vs the personal tool
- **Postgres** persistence — `users` + `approvals` (the audit log).
- **Username/password dashboard** (no Clerk) — login, manage your token + Slack id, view audit; admins manage employees.
- **Per-employee agent tokens** — the hook authenticates as an employee; approvals route to *that* person's Slack DM. Only the intended person can decide.
- Still **Slack Socket Mode**, single workspace. (OAuth + multi-tenant = Phase 1.)
- The **local-first dialog → Slack escalation** in the hook is unchanged.

## Run locally
```bash
npm run db:up      # Postgres in Docker on host port 55432 (5432/5433 were taken)
npm start          # migrates schema, creates bootstrap admin, connects Slack, serves dashboard
```
Open **http://localhost:8787** → log in with `BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD` from `.env`.

## Enroll an employee
1. Dashboard → **Admin → Add employee** (username + temp password).
2. They log in → set their **Slack member id** → **Generate token** → copy the two `env` lines into `~/.claude/settings.json` → `"env"` → restart Claude Code.
   - CLI alternative: `node --env-file=.env scripts/phase0-issue-token.mjs <username> <slackUserId>`

## Each laptop's hook config (`~/.claude/settings.json` → `env`)
```
AIACTIONS_BROKER_URL=https://<your-host>/v1/approvals   # or http://127.0.0.1:8787 for local
AIACTIONS_BROKER_TOKEN=<that employee's aia_… token>
```
Plus the `PreToolUse` hook block pointing at `hooks/claude-approval-hook.mjs`.

## Deploy (pilot)
- Any Node ≥22 host + managed Postgres. Set `DATABASE_URL`, `SESSION_SECRET`,
  `PUBLIC_URL` (https), `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`.
- Run `npm start` under pm2 / systemd / launchd. Point each laptop's
  `AIACTIONS_BROKER_URL` at `https://<host>/v1/approvals`.

## Security (pilot level)
- Tokens stored as SHA-256 hashes; passwords via scrypt; signed session cookies; only the target Slack user may resolve an approval.
- **Phase 1 hardening:** Slack OAuth + public signed webhook, full multi-tenant isolation, encrypted token storage, command/secret redaction, SSO, billing.
