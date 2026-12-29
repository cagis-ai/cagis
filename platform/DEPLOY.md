# Deploying CAGIS to a server

This deploys the **CAGIS** platform — the NestJS **API** and the Next.js **web dashboard** —
onto a Linux server.

## Quick start — fresh server, scripted (no ArgoCD)

For a **brand-new box with nothing on it** (no Node, Postgres, or nginx), the shell lifecycle installs and
runs everything. All scripts are idempotent; each has `--help`.

```bash
sudo git clone https://github.com/cagis-ai/cagis.git /srv/CAGIS
sudo chown -R "$(id -un)":"$(id -gn)" /srv/CAGIS   # own the tree so the build (npm ci) can write to it
cd /srv/CAGIS

sudo ./provision.sh          # install Node 22 + PostgreSQL 16 + nginx + a 'cagis' service user
                             #   --no-postgres if you use an external DB · --dry-run to preview
./setup.sh                   # write apps/api/.env (generates secrets ONCE), npm ci, create+migrate the
                             #   DB, build api+web, seed the first admin (prints the password once)
sudo platform/deploy/systemd/install-systemd.sh   # run api+web as systemd services (chowns to 'cagis')
#   … or just:  ./start.sh --prod        (background nohup, good for a quick trial)

# Front door: nginx + Let's Encrypt TLS for your domain, and set the public-URL env. Point the domain's
# DNS at this server FIRST (certbot validates over HTTP). Then rebuild the web (NEXT_PUBLIC_API_URL is
# baked in at build time) and restart:
sudo ./setup-nginx.sh <your-domain> --email=you@<your-domain>   # add --www / --gateways as needed; --help for all
# rebuild the web from platform/ (that's where the npm workspaces live), then restart:
(cd platform && npm run build --workspace @cagis/web) && sudo systemctl restart cagis-web cagis-api

sudo ./setup-logs.sh                     # cap the systemd journal + rotate logs (recommended on a small disk)
curl -s https://<your-domain>/api/healthz     # {"ok":true,...}

# Super-admin login (CAGIS_SUPERADMIN=1, on by default) is created once and PRINTED on every restart:
journalctl -u cagis-api | grep -A6 'SUPER ADMIN' | tail -8    # or read apps/api/.superadmin.json (chmod 600)
```
(You run `provision.sh` and `install-systemd.sh` with `sudo` — they need root — but `setup.sh` as your
normal user so the build writes into the tree you just took ownership of; `install-systemd.sh` then
re-owns it to the `cagis` service account for runtime.)

> **Logged in as root?** Drop the `sudo` prefixes and the `chown` line — run `git clone`, `./provision.sh`,
> `./setup.sh`, `./platform/deploy/systemd/install-systemd.sh` directly. `db-init` reaches the local
> `postgres` superuser via `runuser`/`su` (no `sudo` needed), and the services still run as the unprivileged
> `cagis` account that `install-systemd.sh` creates. (`provision.sh` and `setup.sh` print the exact next
> command without `sudo` when you're root.)

`setup-nginx.sh` (above) writes the vhost, obtains the cert, and sets the public-URL env — §6 documents the
config it generates + a fully manual alternative. Point agents at the host (§8). Other lifecycle commands:
`./db-init.sh` (re-create role/db + migrate), `./seed.sh --demo` (demo tenant), `./stop.sh`, and
`./start.sh --gateways` (also run the MCP/LLM gateways). Prefer **containers** or **Kubernetes**? See the
callout under *What runs where* and `platform/deploy/k8s/`. Moving an **existing** CAGIS database to this
server instead of starting fresh? Follow *§1 Move an existing database* below before `./setup.sh`.

> **Note:** the manual steps (§0–§8) show exactly what the scripts automate, for anyone who wants to do it
> by hand — they assume **PostgreSQL 16 is already installed**.

## What runs where

| Component | Port | Binds | Notes |
|-----------|------|-------|-------|
| API (NestJS 11) | `8091` | `127.0.0.1` (set `API_HOST=0.0.0.0` in containers) | Reverse-proxied; the browser calls it directly via `NEXT_PUBLIC_API_URL` |
| Web (Next.js 16) | `8090` | all | `next start` |
| Postgres 16 | `5432` | — | assumed already present |
| MCP gateway (optional) | `8092` | all | Hosted-surface (claude.ai / Cowork) governance — `services/mcp-gateway/README.md` |
| LLM gateway (optional) | `8093` | all | Model proxy + metering/routing — `services/llm-gateway/README.md` |

The API has `synchronize:false` in production — it never creates or alters tables. **The schema comes
from `deploy/migrate.sql`** (idempotent `CREATE … IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`), which
`db-init.sh`, `start.sh`, `deploy.sh`, the k8s migrate initContainer and the Compose api service (before
every boot) apply on the way up; `DB_SYNC=1` is a fresh-database convenience for Compose only.

> **Prefer containers?** `docker compose -f docker-compose.stack.yml up --build` runs this whole stack
> (all four services + nginx + Postgres) from one image — see the README's "Run the whole platform with
> Docker Compose". For **Kubernetes**, the manifests (one image, `migrate` init container + `seed` Job,
> Services + ingress) are in [`platform/deploy/k8s/`](deploy/k8s/README.md). The steps below are the
> systemd single-host layout.

### LLM routing & budgets resolve org → team → user

The LLM gateway's routing policy and spend budgets are **hierarchical**. Each of `orgs`, `teams`, and
`users` may carry its own `routing_policy` + `budget_policy` (JSONB); the gateway resolves the effective
policy **per developer** off their agent token (their user → their team → org):

- **Keys / routing — most-specific configured level wins _wholesale_** (user > team > org). `null` at a
  level inherits the level above; a team or developer can bring its own provider key + fallback chain (a
  cost center, or a developer's BYO key). Provider keys are **AES-encrypted at rest** with `SESSION_SECRET`
  at every level, and only ever decrypted for the gateway on `POST /v1/routing` (which also requires
  `CAGIS_GATEWAY_SECRET`).
- **Budgets _stack_** — the org cap is always enforced; a team/user budget adds a **tighter** sub-cap
  (never a looser one), each measured against that level's this-calendar-month spend, and the tightest
  breach blocks first. So a per-developer budget can never loosen the org ceiling.

**Deploy implications:** none special. The four columns (`teams/users.routing_policy` + `budget_policy`)
are **additive** and auto-applied by the migrate step (`deploy.sh` / `start.sh` / the k8s migrate
initContainer). The **gateways need no change or redeploy** — they cache policy per agent-token hash and
just receive the resolved policy. The dashboard adds an **Org / Team / Developer** scope selector to the
LLM routing + Budgets pages, so a normal **web rebuild** (the default `./deploy.sh`, not `--api-only`)
picks it up. Admins set any level; developers can self-serve their own key via `PUT /me/routing`.

### Binding to a custom host / port

By default the **API binds `127.0.0.1`** (loopback) — it assumes a reverse proxy on the same host
(section 6). To expose it on a different interface/port, set two env vars in `apps/api/.env` (or as
systemd `Environment=` lines) and restart:

```ini
API_HOST=0.0.0.0     # bind all interfaces (default 127.0.0.1). Or a specific NIC IP, e.g. 10.0.0.5
API_PORT=9091        # any port (default falls back to 4000 if unset)
```

```bash
sudo systemctl restart cagis-api
curl http://<host-or-ip>:9091/healthz     # → {"ok":true,...}
```

The **web** (`next start`) already listens on **all interfaces (`0.0.0.0`)**; its port is the `-p` flag
in `apps/web/package.json` (`next start -p 8090`). To change it, either edit that flag, or override the
service command with a systemd drop-in:

```bash
sudo mkdir -p /etc/systemd/system/cagis-web.service.d
sudo tee /etc/systemd/system/cagis-web.service.d/port.conf >/dev/null <<'EOF'
[Service]
ExecStart=
ExecStart=/usr/bin/npm exec --workspace @cagis/web -- next start -H 0.0.0.0 -p 9090
EOF
sudo systemctl daemon-reload && sudo systemctl restart cagis-web
```

**Two things to get right when you change the API host/port:**

1. **Rebuild the web.** The browser calls the API directly at the URL baked into the build
   (`NEXT_PUBLIC_API_URL`, section 4) — it is a *build-time* value. After changing where the API is
   reachable, update `apps/web/.env.local` and rebuild the web (from `platform/`:
   `npm run build --workspace @cagis/web`), or the dashboard will keep calling the old address.
2. **Firewall it.** `127.0.0.1` is the safe default *because* only a same-host proxy reaches it.
   Binding `0.0.0.0` puts the API on the network directly — restrict the port with a firewall/security
   group and terminate TLS in front of it (don't expose a raw `http://` API to the internet).

(The optional gateways take a plain `PORT` env — e.g. `PORT=9092` for the MCP gateway, `PORT=9093` for
the LLM gateway — and already bind all interfaces.)

---

## Shipping updates (after first-time setup)

For the **root single-origin** deploy (the scripted quick-start above), ship subsequent changes with:

```bash
cd /srv/CAGIS && sudo ./deploy.sh          # git pull → migrate → build api+web → restart systemd → health-check
#   --api-only / --web-only to build just one · --deps to force npm ci · --dry-run to preview
```

**Dependencies are installed automatically when they change.** `deploy.sh` compares `platform/package-lock.json`
against the hash it recorded at the last successful install (in `.run/.deps-lock.sha`); on a mismatch — or the
first deploy after this was added — it runs `npm ci` before building. This is what keeps a dependency bump safe:
e.g. the TypeScript 5→6 upgrade made the tsconfig TS6-only (`"ignoreDeprecations": "6.0"`), so a deploy that
built against a stale TypeScript 5 would fail with `TS5103`. `--deps` still forces a reinstall on demand.

**`healthz.commit` is verifiable on this path too.** The k8s/Docker path bakes `GIT_SHA` into the image via
the Dockerfile; the shell/systemd path has no image build, so `deploy.sh` stamps the deployed short SHA (and
`BUILD_TIME`) into `apps/api/.env` (systemd loads it as an `EnvironmentFile`) right after the pull — an
idempotent upsert that never touches the generated secrets. The API reports it on restart, and the deploy's
health check prints `healthz.commit=<sha> (matches deployed HEAD)` as proof the new build is actually live;
a mismatch warning means the API didn't restart onto it. Before this, `curl .../api/healthz | jq .commit`
always returned `"dev"` on a droplet, so a deploy couldn't be verified — do not trust an old `"dev"` reading.

For the older **sub-path staging** layout (web at `/cagis`), use the staging script instead — it rebuilds
the web with `BASE_PATH=/cagis`, so do **not** run it against the root layout:

```bash
sudo /srv/CAGIS/platform/deploy/deploy-staging.sh
```

It pulls, runs `deploy/migrate.sql` (idempotent column adds), `npm install`, builds the API +
web (with `BASE_PATH=/cagis`), re-owns files to `cagis`, restarts both services, and
health-checks. Secrets live in `apps/api/.env` (see `apps/api/.env.example`) — not the script.
**First-time** setup (database, systemd, nginx + the per-location `proxy_read_timeout`) is the rest of
this doc.

---

## 0. Prerequisites on the server

- **Node 22.12+** (Node 22 LTS; the API will not start on older releases). The repo runs TypeScript
  via `tsc` build — no special runtime.
- **PostgreSQL 16** (present already).
- `git`, plus `nginx` + `certbot` if you want TLS (recommended).

---

## 1. Create the database (or move an existing one)

**Fresh install:** `./db-init.sh` creates the role and database and applies `deploy/migrate.sql`
(`./setup.sh` runs it for you). By hand, create the role + database below and apply
`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f platform/deploy/migrate.sql`.

**Moving an existing CAGIS install:** take a dump on the old server
(`pg_dump "$DATABASE_URL" --no-owner --no-privileges > cagis.sql`), copy it over **securely** (it
contains password and token hashes — see the warning at the bottom), and load it into the new database.
A `--no-owner --no-privileges` dump adapts to whatever role you load it as — pick any name, just match it
in `DATABASE_URL` later. Then apply `migrate.sql` to bring the schema up to date.

```bash
sudo -u postgres psql <<'SQL'
CREATE ROLE cagis WITH LOGIN PASSWORD 'CHANGE-ME-strong-password';
CREATE DATABASE cagis OWNER cagis;
SQL

# moving an existing install only: load schema + data from your dump
psql "postgresql://cagis:CHANGE-ME-strong-password@127.0.0.1:5432/cagis" < /tmp/cagis.sql
```

> **Keep the audit history.** The `approvals` table is the hash-chained governance-decision audit log;
> deleting rows from it is exactly what audit-chain verification is built to detect, so carry it over whole.

Then delete the dump from `/tmp` once loaded.

---

## 2. Get the code

```bash
sudo git clone https://github.com/cagis-ai/cagis.git /srv/CAGIS
cd /srv/CAGIS/platform
npm install            # installs both workspaces (@cagis/api, @cagis/web)
```

---

## 3. Configure + build the API

Create `/srv/CAGIS/platform/apps/api/.env`:

```ini
DATABASE_URL=postgresql://cagis:CHANGE-ME-strong-password@127.0.0.1:5432/cagis
API_PORT=8091
# Generate ONCE: openssl rand -hex 32 — and keep it stable.
# SESSION_SECRET signs sessions AND is the AES key for connector/provider secrets at rest. Changing it
# logs everyone out, makes every stored connector/provider secret undecryptable (re-enter them), and — if
# CAGIS_CHAIN_KEY is unset — breaks audit-chain verification. Passwords and agent tokens still work.
SESSION_SECRET=PASTE-A-LONG-RANDOM-HEX

# Shared secret between the API and the optional gateways (prove "I am the gateway" on /v1/routing,
# /v1/mcp/oauth). Only needed if you run the LLM/MCP gateways. openssl rand -hex 24
# CAGIS_GATEWAY_SECRET=PASTE-A-LONG-RANDOM-HEX

# HMAC key for the tamper-evident audit + decision chains, kept SEPARATE from SESSION_SECRET so leaking
# the at-rest key alone can't forge history. Set once and keep STABLE: rotating it after rows are chained
# makes them fail verify — re-key (below) or run with AUDIT_ALLOW_LEGACY_SHA256=1 during a transition.
# Falls back to SESSION_SECRET if unset. openssl rand -hex 32
CAGIS_CHAIN_KEY=PASTE-A-LONG-RANDOM-HEX

# You never fill these by hand:
#   • Local / VM:  `./setup.sh` generates SESSION_SECRET + CAGIS_GATEWAY_SECRET + CAGIS_CHAIN_KEY into
#     the API .env (one-time — it never overwrites, so they stay stable).
#   • Kubernetes / ArgoCD:  CAGIS_CHAIN_KEY is auto-generated IN-CLUSTER by chain-key-bootstrap.yaml
#     (a Job that creates the `cagis-chain-key` Secret once, in an earlier sync-wave than the API, and
#     never overwrites it — fully declarative, no script). Provide SESSION_SECRET + CAGIS_GATEWAY_SECRET
#     via your usual Secret flow; `gen-secret.sh` can fill a plain-kubectl secret if you're not on GitOps.
# Migrations are always automatic (setup.sh/start.sh apply migrate.sql; on k8s a migrate initContainer
# runs on every rollout) — no manual DB step, ever.

# --- SSO (OIDC & SAML) — the redirect/landing bases are taken from config, NEVER the Host header ---
# SSO_REDIRECT_BASE = the API's public base (OIDC redirect_uri = <base>/auth/sso/callback; SAML ACS =
#   <base>/auth/saml/acs; SP entityID = <base>/auth/saml/metadata). SSO_WEB_BASE = where to land the
#   browser after login. Per-org IdP config (issuer/clientId/secret, or SAML entityID/SSO-URL/cert +
#   allowed domains) is set in the dashboard → Org governance, not here.
# SSO_REDIRECT_BASE=https://cagis.example.com
# SSO_WEB_BASE=https://cagis.example.com
# SAML_SP_ENTITY_ID=   # optional override; defaults to <SSO_REDIRECT_BASE>/auth/saml/metadata

# --- Audit chain ---
# New audit rows are HMAC-keyed by default. Only set this if MIGRATING a pre-hardening DB that still
# has legacy unkeyed-sha256 rows (opt-in, weaker); leave UNSET for HMAC-required (recommended).
# AUDIT_ALLOW_LEGACY_SHA256=1

# Optional: dir the /download endpoint serves bootstrap hooks from. Defaults to the repo's
# plugin/hooks/ when unset — leave it out unless overriding. (If you previously set
# HOOKS_DIR=/srv/CAGIS/hooks, remove it: that dir no longer exists.)
# HOOKS_DIR=/srv/CAGIS/plugin/hooks
```

After first boot, configure **SSO/SAML** and **SIEM connectors** from the dashboard (admin):
- **Org governance** → Single sign-on (OIDC or SAML 2.0). For SAML, hand your IdP the ACS/entityID/
  metadata URLs shown on that page; enabling requires the IdP details + ≥1 allowed email domain.
- **Org governance → Event connectors** → stream governance events to Splunk HEC / Datadog / Microsoft
  Sentinel / Elasticsearch / syslog / a generic signed webhook. Public collectors only unless
  `CAGIS_WEBHOOK_ALLOW_PRIVATE=1` (on-prem internal collector).
- **Policy** → the emergency **kill switch** (arm = deny all org-wide). **Audit** → chain-verify badge.
- **Quality** → deterministic session/asset scores compute on read (no setup). The opt-in scorers are
  off by default: the **Jev/TypeSafe** session judge (redacted transcripts, under a DPA) and **GitHub/
  CodeRabbit** PR scoring (a read-only token). Enable them on the Quality page.

**Scheduling quality scores.** There is no in-process scheduler (by design — same as connector syncs);
drive the scorers from an external cron hitting one endpoint with an org-admin token:
```bash
# nightly: refresh all quality scores for the org (deterministic rescore + Jev judge + GitHub sync;
# the opt-in jobs no-op when disabled). Best-effort — one job failing never blocks the others.
curl -fsS -X POST https://<host>/api/quality/run -H "authorization: Bearer $CAGIS_ADMIN_JWT" \
  -H 'content-type: application/json' -d '{"days":30}'
```

Build:

```bash
npm --workspace @cagis/api run build      # → apps/api/dist
```

---

## 4. Configure + build the Web

`NEXT_PUBLIC_API_URL` is **baked in at build time**, so it must be the public URL the browser
will use to reach the API — set it **before** building.

Create `/srv/CAGIS/platform/apps/web/.env.local`:

```ini
NEXT_PUBLIC_API_URL=https://api.your-domain.com
```

Build:

```bash
npm --workspace @cagis/web run build       # → apps/web/.next
```

---

## 5. Run both as services (systemd)

**First, create the service account the units run as** — skipping this is the #1 startup
failure (`status=217/USER`, because systemd can't resolve a non-existent user):

```bash
sudo useradd --system --no-create-home --home-dir /srv/CAGIS --shell /usr/sbin/nologin cagis
sudo chown -R cagis:cagis /srv/CAGIS
```

> The units use `/usr/bin/node`. If `which node` shows a different path (nvm / nodesource),
> update `ExecStart` to match — a wrong binary path gives `status=203/EXEC`.

`/etc/systemd/system/cagis-api.service`:

```ini
[Unit]
Description=CAGIS API
After=network.target postgresql.service

[Service]
WorkingDirectory=/srv/CAGIS/platform/apps/api
# load the .env from step 3 via systemd (works on any Node version, no cwd dependency)
EnvironmentFile=/srv/CAGIS/platform/apps/api/.env
ExecStart=/usr/bin/node dist/main.js
Restart=always
RestartSec=3
User=cagis
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/cagis-web.service`:

```ini
[Unit]
Description=CAGIS Web
After=network.target cagis-api.service

[Service]
# run from the monorepo root so npm resolves the hoisted `next` reliably
WorkingDirectory=/srv/CAGIS/platform
ExecStart=/usr/bin/npm run start --workspace @cagis/web
Restart=always
RestartSec=3
User=cagis
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cagis-api cagis-web
sudo systemctl status cagis-api cagis-web
```

---

## 6. Reverse proxy + TLS (nginx)

> **Scripted:** `sudo ./setup-nginx.sh <domain> --email=you@<domain>` generates the single-origin vhost
> below (dashboard at `/`, API at `/api`, `--gateways` adds `/mcp` + `/llm`), installs it, runs
> `certbot --nginx` for the cert + HTTP→HTTPS redirect, and sets `NEXT_PUBLIC_API_URL` / `SSO_*` in the env.
> Point the domain's DNS at the box first. Rebuild the web afterward (`NEXT_PUBLIC_API_URL` is build-time).
> The rest of this section is the config it produces + a fully manual alternative. Canonical file:
> [`platform/deploy/nginx/cagis.conf`](deploy/nginx/cagis.conf).

The API binds to `127.0.0.1`, so nginx must run on the **same host** (or change the bind in
`apps/api/src/main.ts` to `0.0.0.0` and firewall the port). Two server blocks:

```nginx
# API — api.your-domain.com → 127.0.0.1:8091
server {
  server_name api.your-domain.com;
  location / {
    proxy_pass http://127.0.0.1:8091; proxy_set_header Host $host;
    proxy_read_timeout 300s;   # audit-chain verify on a large history can exceed nginx's 60s default
  }
}
# Dashboard — app.your-domain.com → 127.0.0.1:8090
server {
  server_name app.your-domain.com;
  location / { proxy_pass http://127.0.0.1:8090; proxy_set_header Host $host; }
}
```

(If you run the LLM / MCP gateways, add their `/llm` and `/mcp` locations from
[`platform/deploy/nginx/cagis.conf`](deploy/nginx/cagis.conf) — the LLM one **needs** the long
streaming timeout + `client_max_body_size`.)

```bash
sudo certbot --nginx -d api.your-domain.com -d app.your-domain.com
```

(CORS is already open on the API — `cors: true` — so a separate dashboard origin works.)

---

## 7. Verify

```bash
curl https://api.your-domain.com/healthz          # → 200
```

Open `https://app.your-domain.com` and log in. If you moved an existing database, **existing accounts
carry over** (passwords are hashed and still valid). On a fresh database, the platform super-admin
login is printed to the API journal on every start
(`journalctl -u cagis-api | grep -A6 'SUPER ADMIN' | tail -8`, or read `apps/api/.superadmin.json`).

Open **Audit** to confirm the dashboard talks to the API.

---

## 8. Point agents / the plugin at the server

On each developer machine, edit `~/.cagis/config.json`:

```json
{ "token": "<unchanged — the agent tokens carried over>", "apiBase": "https://api.your-domain.com" }
```

If you moved an existing database, agent tokens survive the dump (`users.api_token_hash` is included),
so existing tokens keep working — just repoint `apiBase`. Otherwise generate tokens under **My Agent**.

### One-command endpoint install (served by your own server)

Developers don't hand-edit anything — the web app serves `install.sh` at your host root, and it
does the whole setup in one run (prompts for URL + token, wires Claude Code + Codex if it is installed,
verifies; `--agent <id>` / `--all-agents` wire other agents, see the
[support matrix](../README.md#supported-agents)):

```bash
curl -fsSL https://your-domain.com/install.sh | sh
```

Non-interactive (MDM / paste): `… | sh -s -- --url https://your-domain.com/api --token cagis_…`.

**The runtime comes from your own server, not GitHub.** `install.sh` fetches the `cagis` runtime
from **your own server**: it derives the download base from `--url` as
`<url>/downloads`, and the API serves a **version-matched** Node bundle (`cagis-cli.tar.gz`) there,
prebuilt by the Dockerfile from the shipped `plugin/` (identical recipe to the release's `bundle`
job). So a bare `curl … | sh` works on an air-gapped network, or from a fork with no published Releases.

- The `--url` you pass **must include `/api`** (that's how the installer locates `/downloads`). The
  interactive prompt **requires** a URL — a self-hosted server has no default to fall back on.
- The bundle is built with the same recipe as the release's `bundle` job. It isn't byte-identical to a
  GitHub-released one (different tar/gzip embed different mtimes), but that's fine — `install.sh` only
  ever checks a tarball against the `.sha256` served from the **same** source.
- To also serve the compiled, no-Node binaries (`cagis-<os>-<arch>`, ~60–90 MB each — not baked by
  default), drop them plus their `.sha256` files into the API's `CAGIS_DOWNLOADS_DIR`. Note these are
  served **verbatim** (not version-matched like the bundle), and `install.sh` **prefers** a compiled
  binary over the bundle — so replace them on every upgrade or endpoints keep installing the old CLI.
- **Multi-replica:** rely on the Dockerfile-baked `/app/downloads` (all replicas run one image digest,
  so the bytes + `.sha256` are identical everywhere). Don't run >1 replica that builds the bundle
  on the fly — a tarball and its `.sha256` could then come from different replicas and fail to verify.
- To point at a CDN/mirror instead, set `CAGIS_RELEASE_BASE` (it overrides the `--url` derivation).

---

## Hosting under a sub-path (e.g. `https://host/cagis`) instead of at the root

> **The default is the ROOT** — the image builds the web with an empty basePath, the committed
> [`cagis.conf`](deploy/nginx/cagis.conf) serves `/` → web + `/api` → API, and most single-domain
> deploys want that. This section is the OPTIONAL sub-path variant.

If you instead serve everything under one host + path — web at `https://host/cagis`, API at
`https://host/cagis/api` — **three layers must agree on the prefix.** Missing any one gives a
blank page with `/_next/*` 404s, or a 404 on the path itself. Build the image with
`--build-arg WEB_BASE_PATH=/cagis --build-arg WEB_API_URL=https://host/cagis/api`, then:

**1. Next.js `basePath`** — `next.config.mjs` already reads it from `BASE_PATH`:

```js
const basePath = process.env.BASE_PATH || "";
const nextConfig = { reactStrictMode: true, basePath };
```

**2. Build with the prefix + sub-path API URL baked in** (both are build-time):

```bash
cd /srv/CAGIS/platform
rm -rf apps/web/.next
BASE_PATH=/cagis NEXT_PUBLIC_API_URL=https://host/cagis/api \
  npm --workspace @cagis/web run build
grep -o '"basePath":"[^"]*"' apps/web/.next/required-server-files.json   # must print "/cagis"
```

**3. `BASE_PATH` at RUNTIME too — the easy-to-miss gotcha.** `next start` re-evaluates
`next.config.mjs` at runtime, so without `BASE_PATH` in the service env it recomputes
`basePath=""` and serves at root again (symptom: `/cagis` → 404 while `/` → 200, even though
the build baked in `/cagis`). Add a systemd drop-in:

```bash
sudo mkdir -p /etc/systemd/system/cagis-web.service.d
sudo tee /etc/systemd/system/cagis-web.service.d/basepath.conf >/dev/null <<'EOF'
[Service]
Environment=BASE_PATH=/cagis
EOF
sudo systemctl daemon-reload && sudo systemctl restart cagis-web
```

**4. nginx** — strip the prefix for the API, preserve it for the web app. The trailing slashes
are the whole trick. **The canonical, ready-to-use copy of this whole block lives at
[`platform/deploy/nginx/cagis.conf`](deploy/nginx/cagis.conf)** (with the per-location
`proxy_read_timeout` rationale) — copy that to `/etc/nginx/sites-available/`, fill the host +
cert placeholders, `nginx -t && systemctl reload nginx`. The excerpt below is kept in sync:

```nginx
# /cagis/api/* → API backend, prefix STRIPPED (the API has no path prefix of its own)
location /cagis/api/ {
    proxy_pass http://127.0.0.1:8091/;     # trailing slash strips "/cagis/api/"
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 300s;               # audit-chain verify on a large history can exceed the 60s default
    proxy_send_timeout 300s;
}
# /cagis/mcp → MCP gateway (hosted-surface governance). Full annotated block: services/mcp-gateway/README.md
location /cagis/mcp {
    proxy_pass http://127.0.0.1:8092/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_read_timeout 600s; proxy_send_timeout 600s; proxy_buffering off;  # headroom; gate hold is clamped <=55s
}
# /cagis/llm → LLM gateway (model routing + per-user metering). Full block: services/llm-gateway/README.md
#   Streaming model proxy → buffering OFF, long timeouts, and client_max_body_size (else big prompts 413).
location /cagis/llm/ {   # trailing slash: a bare prefix would also capture /cagis/llms.txt
    proxy_pass http://127.0.0.1:8093/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_set_header Authorization $http_authorization;
    proxy_set_header X-Api-Key $http_x_api_key;
    proxy_buffering off; proxy_request_buffering off;
    client_max_body_size 12m;              # gateway caps at 10 MB (CAGIS_LLM_MAX_BODY)
    proxy_read_timeout 3600s; proxy_send_timeout 3600s;
}
# /cagis/* → Next.js (basePath=/cagis), prefix PRESERVED (incl. /cagis/_next/*)
location /cagis {
    proxy_pass http://127.0.0.1:8090;      # NO trailing slash → full path passed through
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

nginx matches the longest prefix, so `/cagis/api/*`, `/cagis/mcp/*`, and `/cagis/llm/*`
always land on their specific blocks and everything else falls through to the web app. The `/mcp`
and `/llm` locations are only needed once you install those gateway units (their READMEs cover it).

**5. Agents / plugin** — point `~/.cagis/config.json` `apiBase` at the sub-path:
`"apiBase": "https://host/cagis/api"` (the hook appends `/v1/...`; nginx strips `/cagis/api`).

**Verify:**
```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8090/cagis   # 200  (root / → 404, expected)
curl -s https://host/cagis/api/healthz                                 # {"ok":true,...}
```

---

## ⚠️ A database dump contains secrets

A dump of a CAGIS database includes password and agent-token **hashes**, and connector secrets encrypted
with your `SESSION_SECRET`. Treat it like a credential:

- transfer over `scp`/`ssh` only — never email, chat, or `git`
- delete it from `/tmp` (and anywhere else) once loaded
- keep it **outside** the repo (the repo's `.gitignore` also excludes `*.sql` dumps)

To take a dump (version-matched, portable):

```bash
pg_dump "$DATABASE_URL" --no-owner --no-privileges > ~/cagis-db-$(date +%Y%m%d).sql
```

---

## Fleet rollout — MDM (org-wide) or per-machine (employee)

CAGIS is built so the company **or** the individual employee can turn it on — pick either, both
are supported. The split is the same in both paths: the **plugin + telemetry config** is
non-secret and identical for everyone; the **agent token** is per-employee.

### What's plugin-native vs what needs config

Once the plugin is enabled with a token, **everything is automatic — no env file, no flag, no
setup command:** native approval gating (policy allow/deny/ask, deferring to the agent's own
native prompt; fails closed), on-device behavioral threat detection, inventory, all DLP
enforcement (action-input, prompt block, output tokenize-by-default), **and** usage/cost +
full-context raw-body audit. The SessionStart hook auto-provisions the OTEL env into `~/.claude/settings.json`
from the install-time token + base URL (direct mode → `<base>/v1/otlp`); telemetry is live from
the next Claude Code session. Opt out per machine with `~/.cagis/config.json` `"otel": false`
(or `CAGIS_OTEL_AUTO=0`); MDM managed settings still take precedence if you'd rather centralize.

### Path A — MDM / managed settings (zero-touch for developers)

Push [`deploy/managed-settings.template.json`](deploy/managed-settings.template.json) (drop the
`_comment` key — strict JSON) to the **managed settings** path; it has highest precedence and
users can't override it:

| OS | Path |
|----|------|
| macOS | `/Library/Application Support/ClaudeCode/managed-settings.json` |
| Linux/WSL | `/etc/claude-code/managed-settings.json` |
| Windows | `C:\Program Files\ClaudeCode\managed-settings.json` |

It registers the marketplace (`extraKnownMarketplaces`), auto-enables the plugin
(`enabledPlugins`), and turns on telemetry (`env`). Developers do nothing. Two things remain:

1. **Per-employee token** (not in managed settings — it's per-user): each user gets
   `~/.cagis/config.json` `{ "token": "...", "apiBase": "..." }` (chmod 600) — from the
   dashboard **My Agent → Generate token**, or dropped by a user-scoped MDM profile. Every hook
   and the collector read this file.
2. **Telemetry mode** (the egress choice):
   - **Direct (default, minimal footprint):** OTEL endpoint = `<cagis-base>/v1/otlp` (in the
     template). No daemon on the machine — Claude Code exports straight to the server, which
     scans and **discards** the bodies (records metadata only). The per-employee token rides in
     `OTEL_EXPORTER_OTLP_HEADERS`, which is the one per-user value — set it with
     `cagis-otel-setup.mjs on` (reads `~/.cagis/config.json`) or a user-scoped MDM profile.
   - **Collector (zero-egress, opt-in):** set the OTEL endpoint to `127.0.0.1:4318` and deploy
     the bundled `cagis-otel-collector.mjs` as a daemon (or `cagis-otel-setup.mjs on
     --collector`). Raw bodies are scanned locally; nothing but metadata leaves the machine.

OTEL changes require a **Claude Code restart** to take effect.

### Path B — per-machine (employee self-serve, no MDM)

```bash
claude plugin marketplace add cagis-ai/cagis   # or your fork
claude plugin install cagis@cagis              # enter token + server URL when prompted
```

That's it — telemetry (usage + raw-body audit) auto-provisions on the next session, direct to
your server. The `cagis-otel-setup.mjs` script is now only for opting into the **zero-egress
collector** (`on --collector`) or turning telemetry **off** (`off`); the default direct mode
needs no command and runs nothing in the background.

See [`DLP.md`](../DLP.md) for the full DLP tier reference.
