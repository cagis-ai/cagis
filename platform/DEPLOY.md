# Deploying Reins to a server

This deploys the **Reins** platform — the NestJS **API** and the Next.js **web dashboard** —
onto a Linux server. It assumes **PostgreSQL 16 is already installed and running** on (or
reachable from) that server.

## What runs where

| Component | Port | Binds | Notes |
|-----------|------|-------|-------|
| API (NestJS) | `8091` | `127.0.0.1` only | Reverse-proxied; the browser calls it directly via `NEXT_PUBLIC_API_URL` |
| Web (Next.js) | `8090` | all | `next start` |
| Postgres 16 | `5432` | — | assumed already present |

The API has `synchronize:false` — it never creates or alters tables. **The schema comes
entirely from the database dump below.**

---

## 0. Prerequisites on the server

- **Node 20.6+** (uses `node --env-file`; Node 22 LTS recommended). The repo runs TypeScript
  via `tsc` build — no special runtime.
- **PostgreSQL 16** (present already).
- `git`, plus `nginx` + `certbot` if you want TLS (recommended).

---

## 1. Restore the database

Copy the dump to the server **securely** (it contains secrets — see the warning at the bottom):

```bash
scp ~/aireins-deploy/aireins-db-20260617.sql  user@server:/tmp/
```

Create a database + role, then load the dump. The dump is `--no-owner --no-privileges`, so it
adapts to whatever role you load it as — pick any name, just match it in `DATABASE_URL` later.

```bash
sudo -u postgres psql <<'SQL'
CREATE ROLE aireins WITH LOGIN PASSWORD 'CHANGE-ME-strong-password';
CREATE DATABASE aireins OWNER aireins;
SQL

# load schema + data into the fresh DB
psql "postgresql://aireins:CHANGE-ME-strong-password@127.0.0.1:5432/aireins" < /tmp/aireins-db-20260617.sql
```

> **Start with a clean audit?** The dump carries the existing audit history (incl. test rows).
> Either load `aireins-db-20260617-clean.sql` instead (same data, no `approvals` rows), or run
> `TRUNCATE approvals;` after loading. Tenants, users, policy, and Slack config are unaffected.

Then delete the dump from `/tmp` once loaded.

---

## 2. Get the code

```bash
sudo git clone https://github.com/dinesh2648/AIReins.git /srv/AIReins
cd /srv/AIReins/platform
npm install            # installs both workspaces (@aireins/api, @aireins/web)
```

---

## 3. Configure + build the API

Create `/srv/AIReins/platform/apps/api/.env`:

```ini
DATABASE_URL=postgresql://aireins:CHANGE-ME-strong-password@127.0.0.1:5432/aireins
API_PORT=8091
# Generate fresh: openssl rand -hex 32
# (changing this just forces everyone to log in again — passwords/tokens still work)
SESSION_SECRET=PASTE-A-LONG-RANDOM-HEX
# Absolute path to the repo's hooks/ dir (served at /download for laptop setup)
HOOKS_DIR=/srv/AIReins/hooks
# Live Slack button delivery — enable on EXACTLY ONE instance (see the Slack note below)
ENABLE_SLACK_DELIVERY=1
```

Build:

```bash
npm --workspace @aireins/api run build      # → apps/api/dist
```

---

## 4. Configure + build the Web

`NEXT_PUBLIC_API_URL` is **baked in at build time**, so it must be the public URL the browser
will use to reach the API — set it **before** building.

Create `/srv/AIReins/platform/apps/web/.env.local`:

```ini
NEXT_PUBLIC_API_URL=https://api.your-domain.com
```

Build:

```bash
npm --workspace @aireins/web run build       # → apps/web/.next
```

---

## 5. Run both as services (systemd)

**First, create the service account the units run as** — skipping this is the #1 startup
failure (`status=217/USER`, because systemd can't resolve a non-existent user):

```bash
sudo useradd --system --no-create-home --home-dir /srv/AIReins --shell /usr/sbin/nologin aireins
sudo chown -R aireins:aireins /srv/AIReins
```

> The units use `/usr/bin/node`. If `which node` shows a different path (nvm / nodesource),
> update `ExecStart` to match — a wrong binary path gives `status=203/EXEC`.

`/etc/systemd/system/aireins-api.service`:

```ini
[Unit]
Description=Reins API
After=network.target postgresql.service

[Service]
WorkingDirectory=/srv/AIReins/platform/apps/api
# load the .env from step 3 via systemd (works on any Node version, no cwd dependency)
EnvironmentFile=/srv/AIReins/platform/apps/api/.env
ExecStart=/usr/bin/node dist/main.js
Restart=always
RestartSec=3
User=aireins
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/aireins-web.service`:

```ini
[Unit]
Description=Reins Web
After=network.target aireins-api.service

[Service]
# run from the monorepo root so npm resolves the hoisted `next` reliably
WorkingDirectory=/srv/AIReins/platform
ExecStart=/usr/bin/npm run start --workspace @aireins/web
Restart=always
RestartSec=3
User=aireins
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now aireins-api aireins-web
sudo systemctl status aireins-api aireins-web
```

---

## 6. Reverse proxy + TLS (nginx)

The API binds to `127.0.0.1`, so nginx must run on the **same host** (or change the bind in
`apps/api/src/main.ts` to `0.0.0.0` and firewall the port). Two server blocks:

```nginx
# API — api.your-domain.com → 127.0.0.1:8091
server {
  server_name api.your-domain.com;
  location / { proxy_pass http://127.0.0.1:8091; proxy_set_header Host $host; }
}
# Dashboard — app.your-domain.com → 127.0.0.1:8090
server {
  server_name app.your-domain.com;
  location / { proxy_pass http://127.0.0.1:8090; proxy_set_header Host $host; }
}
```

```bash
sudo certbot --nginx -d api.your-domain.com -d app.your-domain.com
```

(CORS is already open on the API — `cors: true` — so a separate dashboard origin works.)

---

## 7. Verify

```bash
curl https://api.your-domain.com/healthz          # → 200
```

Open `https://app.your-domain.com` and log in. **Existing accounts carried over** from the dump
(passwords are hashed and still valid):

- `superadmin` — platform owner
- `dinesh` — AstroLabs tenant admin
- `astrolabs_admin` — AstroLabs tenant admin

Open **Audit** to confirm the dashboard talks to the API.

---

## 8. Point agents / the plugin at the server

On each developer machine, edit `~/.aireins/config.json`:

```json
{ "token": "<unchanged — the agent tokens carried over>", "apiBase": "https://api.your-domain.com" }
```

Agent tokens survive the dump (`users.api_token_hash` is included), so existing tokens keep
working — just repoint `apiBase`. Or rotate tokens from **My Agent** in the dashboard.

---

## ⚠️ Slack delivery — enable on ONLY ONE instance

Slack delivery uses **Socket Mode** with the app-level token stored in the `channels` table
(it rides along in the dump). If **both** your laptop and the server run with
`ENABLE_SLACK_DELIVERY=1` using the **same** Slack app, Slack load-balances button clicks
between the two connections → approvals resolve flakily.

Pick one:
- **Move delivery to the server:** set `ENABLE_SLACK_DELIVERY=0` on the laptop
  (`com.aiactions.api` plist) and restart it; keep `=1` on the server.
- **Or** create a separate Slack app for the server and reconfigure the channel on the
  **Integrations** page.

---

## ⚠️ The dump contains secrets

`aireins-db-20260617.sql` includes **plaintext Slack bot/app tokens** (`channels.config`) plus
password and agent-token **hashes**. Treat it like a credential:

- transfer over `scp`/`ssh` only — never email, Slack, or `git`
- delete it from `/tmp` (and anywhere else) once loaded
- it lives in `~/aireins-deploy/` on your machine, **outside** the repo (the repo's `.gitignore`
  also excludes `*.sql` dumps)

To take a fresh dump later (version-matched, portable):

```bash
docker exec aiactions-db pg_dump -U aiactions -d aiactions --no-owner --no-privileges \
  > ~/aireins-deploy/aireins-db-$(date +%Y%m%d).sql
```
