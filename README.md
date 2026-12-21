# CAGIS.ai

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Self-host](https://img.shields.io/badge/deploy-self--host-success.svg)](platform/DEPLOY.md)

**Website:** [cagis.ai](https://cagis.ai) · [Features](https://cagis.ai/features) · [How it works](https://cagis.ai/how-it-works) · [Self-hosting](https://cagis.ai/open-source)

**Guardrails for AI agents.** Govern every move your AI agents make.

> **Open source (AGPL-3.0).** Run the whole control plane on your own infrastructure — audit every line,
> keep your data in your environment. There is one edition and it has every feature: no license fee, no
> seat cap, no paid tier. Questions? Start a [discussion](https://github.com/cagis-ai/cagis/discussions)
> or email [admin@cagis.ai](mailto:admin@cagis.ai).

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
| **`plugin/`** | The **endpoint**. A zero-dependency Claude Code plugin (also a Codex adapter) — Node built-ins only, nothing to `npm install`; an optional compiled binary can be built (see [`plugin/BINARY.md`](plugin/BINARY.md)). Runs the PreToolUse **gate**, the **behavioral threat catalog**, **prompt-injection / jailbreak** scanning, PII/secret **DLP** with tokenization, **inventory**, and usage hooks. One-command install. |
| **`platform/apps/api`** | NestJS 11 API (`:8091`) — JWT auth + **SSO (OIDC & SAML 2.0)**, orgs/users/teams, the **policy engine** (`/v1/policy/evaluate`), **emergency kill switch**, **tamper-evident audit** (HMAC-keyed hash chain + `verify` + signed checkpoints), **injection / MCP-threat** findings, **compliance** crosswalk, DLP policy + forensic tier, outbound **SIEM connectors**, **inventory**, usage/cost + connectors, and the `/v1/*` hook gateway. Sequelize → Postgres. |
| **`platform/apps/web`** | Next.js 16 + React 19 + Tailwind 4 dashboard (`:8090`) — login (password + SSO/SAML), My Agent, Team, Policy (+ kill switch), Threats, PII/DLP, Compliance, Usage & cost, Inventory, Audit, Org governance (SSO/SAML + SIEM connectors), Hosted governance, multi-tenant admin. |
| **`platform/services/llm-gateway`** | Optional LLM proxy (`:8093`) — meters tokens/cost, enforces budgets, and can route/failover across providers. |
| **`platform/services/mcp-gateway`** | Optional OAuth MCP connector (`:8092`) — extends governance to hosted surfaces (claude.ai, Cowork). |
| **`schema/`** | Versioned JSON Schemas for the normalized governance events (request, decision, DLP finding, threat hit). |
| **`platform/deploy`** | `migrate.sql` (the schema), systemd units + installer, the nginx config, Kubernetes manifests (`k8s/`), MDM managed-settings template, macOS launchd examples, and the legacy sub-path deploy script. |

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
- **Prompt-injection / jailbreak detection** — a ReDoS-safe rule catalog (identical on endpoint and
  server) scans the user's prompt and, critically, **tool output** for *indirect* injection: an
  injected instruction in fetched content is flagged as untrusted DATA, not obeyed. Report-only by
  default; hard-block is opt-in (`CAGIS_INJECTION_BLOCK=1`).
- **MCP supply-chain scanning** — on inventory ingest, connected MCP servers are checked for
  tool-name typosquatting (edit-distance), definition drift, hidden-instruction / tool-poisoning, and
  insecure transport, surfaced as findings with a risk score.
- **PII/secret DLP** with reversible **tokenization** — a detected secret is swapped for a vault token
  so its value never reaches the model, the logs, or the wire (only `{detector, count}` metadata leaves
  the machine).

**Governance — native approval policy + fleet controls**
- Policy decides **allow** (auto-approved), **ask** (deferred to the agent's own permission prompt — no
  custom dialog), or **deny** (blocked). The gate **fails closed** on any error.
- **Local/offline enforcement**: the endpoint runs the same catalog the server does, so it governs even
  with no connectivity — `critical → deny`, `high → ask`, `medium/low → observe` (audit-only), all
  overridable per-org. Online, the server policy is authoritative and the local layer is defense-in-depth
  that can only *tighten* the decision, never loosen it.
- **Emergency kill switch** — an org admin can arm a fleet-wide stop: the gate denies every action and
  the permission set locks, org-wide, until disarmed (each toggle audited).
- **Custom threat rules & DLP detectors** — admin-authored, ReDoS-guarded, enforced identically on the
  endpoint and server.

**Audit — tamper-evident + streamed**
- Every allow/deny/ask is **audited** — locally (metadata only) and server-side (attributed to
  source / session / cwd / user).
- The server audit is an **append-only hash chain, keyed with HMAC-SHA256** (per-org `seq`/`prevHash`/
  `rowHash` + a head anchor): a DB-only actor can't forge or silently rewrite history. `GET /approvals/verify`
  walks the chain and reports any mutation, reorder, interior-delete, or tail-truncation.
- **Signed out-of-band checkpoints** stream to your SIEM (and an admin endpoint) so even a
  server-secret-holding rewrite — or a full erase of the table — is detectable against the copy your
  SIEM already received.
- **Asset-integrity drift** — endpoint content-hashes of skill/agent files raise a drift finding when a
  governed asset changes underfoot.

**Identity & integrations**
- **SSO** — OIDC (authorization-code + PKCE) **and** SAML 2.0 (SP-initiated), per-org, with JIT
  member provisioning gated by an allowed-email-domain list.
- **SIEM / event connectors** — stream the governance event trail (blocked/flagged, PII & injection
  detections, the full `decision.logged` trail, audit checkpoints) to **Splunk HEC, Datadog, Microsoft
  Sentinel, Elasticsearch, syslog (TCP/TLS)**, or a generic HMAC-signed webhook — all SSRF-guarded, no
  custom collector needed.
- **Compliance crosswalk** — controls mapped live to **SOC 2, ISO 27001, GDPR, HIPAA, OWASP Agentic
  Top 10, NIST AI RMF, and the EU AI Act**, backed by real enforcement evidence.

**Cost & intelligence**
- Per-user and per-team **token & cost metering** (via telemetry, or precisely via the LLM proxy),
  budgets, model routing/failover, ROI / "spend saved" analytics, and an **inventory** of the AI assets
  on each endpoint.

**Reach**
- Claude Code + Codex (via the deny-only adapter), hosted surfaces (claude.ai / Cowork) via the MCP
  gateway, and a normalized event schema so new agents plug in without changing the server.

---

## Prerequisites

- **Endpoint:** macOS or Linux with **Node ≥ 22.6** — that is all the dependency-free hooks need. No
  compiled binary is published by default; to ship one (no Node on the endpoint), build it with
  `scripts/build-binary.sh` and serve it from your server — see [`plugin/BINARY.md`](plugin/BINARY.md).
- **Platform:** **Node ≥ 22.12** (the API will not start on older 22.x), **Postgres 14+** (Docker
  Compose config included), and npm.

---

## Install on an endpoint (the easy path)

**One command** (for non-technical users — no config files, no `settings.json` editing):

```bash
curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --url https://<your-cagis-host>/api --token cagis_YOUR_TOKEN
```

Your own CAGIS server serves the installer — there is no central download host. Run with no flags in a
terminal and it prompts for the URL and token instead. It fetches the `cagis` runtime from the same
server (`<url>/downloads`, SHA-256 verified: a version-matched Node bundle, or a compiled binary if you
publish one), installs the governance hooks for Claude Code, wires the Codex adapter (skip with
`--no-codex`), self-verifies against `/v1/capabilities`, registers the endpoint, and prints a green
**governed** line. Flags: `--url <api-base>`, `--token <t>`, `--no-codex`, `--dry-run`. The token can also be supplied via the `CAGIS_INSTALL_TOKEN` environment variable (for MDM).

**Or via the Claude Code plugin marketplace** — run these **one at a time**:

```
/plugin marketplace add cagis-ai/cagis
/plugin install cagis@cagis
```

Then reopen Claude Code and run **`cagis install`** in a terminal — that is the step that turns
governance on: it asks for your **server URL** (e.g. `https://<your-cagis-host>/api`) and **agent token**
(`cagis_…`, from the dashboard → **My Agent**), verifies them, saves them to `~/.cagis/config.json`
(mode 600), and wires the hooks into `~/.claude/settings.json` so they run in the CLI and the desktop app.
See [`plugin/README.md`](plugin/README.md) and [`plugin/ONBOARDING.md`](plugin/ONBOARDING.md).

---

## Run the platform (for operators)

### Quick start (local — macOS or Linux)

Three scripts at the repo root run the whole lifecycle. `start.sh` **re-applies the idempotent DB
migrations on every start**, so a schema change is never missed.

```bash
git clone https://github.com/cagis-ai/cagis.git
cd cagis

./setup.sh          # first-time: env files (+ generated secrets), deps, Postgres, migrations, build
./start.sh          # start API (:8091) + web (:8090) in the background; re-runs migrations first
./stop.sh           # stop them   (add --db to also stop Postgres)
```

`./start.sh --prod` builds and serves a production bundle (`next build && next start`) instead of the
dev server; logs and pidfiles live in `.run/`. Then open **http://localhost:8090** and log in as the
admin `setup.sh` seeded (it prints the username + generated password on first run), then generate an
agent token under **My Agent**.

Prereqs for the scripts: **Node ≥ 22.12**, **npm**, and either **Docker** (to run the bundled Postgres)
or a reachable Postgres. `psql` (libpq) is used to apply migrations when present, otherwise the Docker
`db` container's `psql` is used.

### Set up on a VM (from scratch)

A complete runbook for a fresh **Ubuntu 22.04 / 24.04 LTS** cloud VM (adapt `apt` for other distros).
Run as a sudo-capable user.

**1 — System packages + Node ≥ 22.12**

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl ca-certificates build-essential postgresql-client
# Node 22.x (>= 22.12) from NodeSource:
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v            # confirm v22.12 or newer
```

**2 — Docker (runs the bundled Postgres)**

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"          # run docker without sudo
sudo systemctl enable --now docker       # start Docker now and on every boot
newgrp docker                            # apply the group in this shell (or log out/in)
```

> Prefer a managed/native Postgres? Skip Docker — create a database and point `DATABASE_URL` in
> `platform/apps/api/.env` at it (step 4). Everything else is identical; `setup.sh`/`start.sh` detect a
> reachable Postgres and won't start the container.

**3 — Get the code + first-time setup**

```bash
git clone https://github.com/cagis-ai/cagis.git
cd cagis
./setup.sh
```

`setup.sh` writes `platform/apps/api/.env` (with freshly generated `SESSION_SECRET` +
`CAGIS_GATEWAY_SECRET`) and `platform/apps/web/.env.local`, installs dependencies, brings up Postgres,
applies `platform/deploy/migrate.sql`, builds the API and web, and **seeds a first org + admin** — it
prints the login on first run. Override with `SEED_ORG` / `SEED_USERNAME` / `SEED_PASSWORD`, or skip with
`./setup.sh --no-seed` (then create the admin later: `node scripts/seed-admin.mjs`).

### Or: run the whole platform with Docker Compose

One image, one command — brings up **all** services (API, web dashboard, MCP gateway, LLM gateway)
behind an nginx front door, plus Postgres. The gateways are dependency-free scripts that run from the
same image, so there's only one image to build.

```bash
# one time: stable secrets in .env (Compose reads it automatically; .env is gitignored)
grep -q '^SESSION_SECRET=' .env 2>/dev/null || printf 'SESSION_SECRET=%s\nCAGIS_GATEWAY_SECRET=%s\nCAGIS_CHAIN_KEY=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >> .env
docker compose -f docker-compose.stack.yml up --build
```

Everything is then served under **http://localhost:8080/** (the dashboard at the root):

| Path | Service |
|------|---------|
| `/` | Web dashboard |
| `/api` | Control-plane API |
| `/mcp` | MCP gateway (claude.ai / Cowork connector) |
| `/llm` | LLM gateway (model proxy + metering) |

The API applies `platform/deploy/migrate.sql` on every boot and bootstraps a fresh schema (`DB_SYNC=1`).
The DB starts with **no org/user** — create the first admin, then sign in at the root URL:

```bash
docker compose -f docker-compose.stack.yml exec \
  -e SEED_ORG="Acme" -e SEED_USERNAME="admin" -e SEED_PASSWORD="change-me-please" \
  api node scripts/seed-admin.mjs
```

Notes:
- **Secrets:** `SESSION_SECRET`, `CAGIS_GATEWAY_SECRET` and `CAGIS_CHAIN_KEY` fall back to dev defaults
  if unset — the one-time step above writes real ones to `.env`. Keep them **stable**: do not generate
  them inline on the `up` command, because a new `SESSION_SECRET` on the next run makes stored secrets
  undecryptable and a new chain key fails audit verification.
- **Upgrades:** the api service runs `platform/deploy/migrate.sql` (idempotent, additive) before the API
  starts on every boot, as the single-host scripts and Kubernetes do, so `docker compose -f
  docker-compose.stack.yml up --build` on an existing volume upgrades its schema in place. If the
  migration fails, the api container exits and logs `[migrate] FAILED` instead of serving.
- **Port:** set `CAGIS_HTTP_PORT` if `8080` is taken (e.g. `CAGIS_HTTP_PORT=8088`).
- **Base path:** the image serves the dashboard at the **root** by default. To host it under a sub-path
  instead (e.g. `https://host/cagis`), build with `--build-arg WEB_BASE_PATH=/cagis --build-arg
  WEB_API_URL=/cagis/api`, set `BASE_PATH=/cagis` on the web service, and prefix the nginx/ingress
  locations. (Next.js `basePath` is baked at build time — the build value and the runtime `BASE_PATH`
  must match.)
- **TLS:** the compose nginx serves plain HTTP — terminate TLS at your real edge/LB in front of it.
- This stack is for local/self-host demo + integration. The production single-host layout (systemd
  units + host nginx from [`platform/deploy/nginx/cagis.conf`](platform/deploy/nginx/cagis.conf)) is
  in [`platform/DEPLOY.md`](platform/DEPLOY.md).

---

**4 — Configure for external access**

The web app bakes `NEXT_PUBLIC_*` in **at build time**, so point it at the API's **public** address and
rebuild:

```bash
# API served at e.g. https://cagis.example.com/api  (behind a proxy — recommended),
# or http://VM_PUBLIC_IP:8091 for a quick raw-port trial:
echo 'NEXT_PUBLIC_API_URL=https://cagis.example.com/api' > platform/apps/web/.env.local
( cd platform/apps/web && npx --no-install next build )
```

Review `platform/apps/api/.env` (`DATABASE_URL`, `API_PORT`, `SESSION_SECRET`, `CAGIS_GATEWAY_SECRET`) —
the generated secrets are fine; keep this file private (it's gitignored).

**5 — Open the ports**

Open the ports on the VM firewall **and** in your cloud provider's security group:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 8090/tcp        # web
sudo ufw allow 8091/tcp        # API (omit if only reached via the proxy / same host)
sudo ufw --force enable
```

**6 — Run it persistently (systemd)**

`./start.sh --prod` is fine for a quick trial, but on a VM you want restart-on-crash and survive-reboot.
Install three units (repo at `/opt/cagis`; adjust `WorkingDirectory`/`User` to taste). Docker's
Postgres already comes back on boot (`restart: unless-stopped` + `systemctl enable docker`).

```ini
# /etc/systemd/system/cagis-migrate.service — applies idempotent migrations BEFORE the API starts
[Unit]
Description=CAGIS DB migrations (idempotent)
After=network-online.target docker.service
Wants=network-online.target
[Service]
Type=oneshot
WorkingDirectory=/opt/cagis
EnvironmentFile=/opt/cagis/platform/apps/api/.env
ExecStart=/bin/sh -c 'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f platform/deploy/migrate.sql'
```

```ini
# /etc/systemd/system/cagis-api.service
[Unit]
Description=CAGIS API
Requires=cagis-migrate.service
After=cagis-migrate.service
[Service]
WorkingDirectory=/opt/cagis/platform/apps/api
ExecStart=/usr/bin/node --env-file=.env dist/main.js
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/cagis-web.service
[Unit]
Description=CAGIS Web
After=cagis-api.service
[Service]
WorkingDirectory=/opt/cagis/platform/apps/web
Environment=NODE_ENV=production
ExecStart=/usr/bin/npx --no-install next start -p 8090
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cagis-api cagis-web   # pulls in cagis-migrate.service first
```

Migrations now run automatically, before the API, on every boot and restart.

**7 — (Recommended) reverse proxy + TLS**

Terminate TLS and route `/` → web (`:8090`) and `/api` → API (`:8091`) with nginx or Caddy. The full
production recipe — nginx locations, Let's Encrypt, and the **`proxy_read_timeout 600s`** long-poll fix —
is in [`platform/DEPLOY.md`](platform/DEPLOY.md).

**8 — Verify**

```bash
curl -fsS http://127.0.0.1:8091/healthz && echo    # API healthy
sudo systemctl status cagis-api cagis-web          # if using systemd
# then open the web app in a browser (your domain, or http://VM_PUBLIC_IP:8090)
```

Open the dashboard, **log in with the seeded admin** (from step 3), and generate an agent token under
**My Agent**.

**Updating later:** `git pull` then `./start.sh --prod` (re-applies migrations, rebuilds, restarts). On a
systemd VM, run `sudo ./deploy.sh` from the repo root instead — it pulls, migrates, rebuilds the API and
web, restarts the services and health-checks that the new commit is live (`--dry-run` to preview). The
scripted path is in [`platform/DEPLOY.md`](platform/DEPLOY.md) → *Quick start*:
`sudo platform/deploy/systemd/install-systemd.sh` replaces the hand-written units above.

### Configuration

**Platform** (`platform/apps/api/.env`, see `platform/apps/api/.env.example`):

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string. |
| `SESSION_SECRET` | JWT signing secret. |
| `CAGIS_GATEWAY_SECRET` | Shared secret the trusted gateways present (`x-cagis-service`) to reach privileged endpoints. |
| `API_PORT` | API port (default `8091`). |

**Endpoint** — env `CAGIS_*` (highest precedence) → `~/.cagis/config.json` → defaults:

| Variable | Purpose |
|---|---|
| `CAGIS_TOKEN` | The agent token (or `~/.cagis/config.json` `token`). |
| `CAGIS_API_BASE` | Platform API base URL (or config `apiBase`). |
| `CAGIS_POLICY_URL` | Policy-evaluate endpoint (defaults to `<apiBase>/v1/policy/evaluate`). |
| `CAGIS_FAIL_MODE` | Decision when policy is unresolvable — `deny` (default, fail-closed) / `ask` / `allow`. Also what the approval gate's watchdog answers when a run outlives its deadline. |
| `CAGIS_GATE_DEADLINE_MS` | Shortens the approval gate's watchdog deadline (ms). By default the gate answers with the `CAGIS_FAIL_MODE` decision at the calling agent's hook timeout minus a safety margin (20%, at least 2 s — e.g. 24 s under a 30 s timeout), because several agents run the tool when a hook times out. It can never be set past that default. |
| `CAGIS_SOURCE` | Legacy agent label, read by the **approval gate only**. Wire a supported agent with `cagis install --agent <id>` (its hooks then pass `--agent <id>`; see `cagis agents`). A value that names a supported adapter (stable or beta, e.g. `codex`, `cursor`) selects that adapter, so the gate answers in that agent's own format with its deny semantics. Any other value keeps Claude Code's format but is still sent as the audit `source` (the server maps unknown labels to `other`): for a harness CAGIS has **no adapter** for, wire the gate as `CAGIS_SOURCE=<harness> CAGIS_DENY_ONLY=1 cagis hook approval`. Ignored by the prompt/output/usage/session hooks. |
| `CAGIS_DENY_ONLY` | `1` makes the approval gate deny-only: an `ask` is enforced as a deny (for a harness that cannot prompt for approval). |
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

Three supported modes, one image and one codebase — all documented in
[`platform/DEPLOY.md`](platform/DEPLOY.md):

- **Single host (shell + systemd):** `sudo ./provision.sh` → `./setup.sh` →
  `sudo platform/deploy/systemd/install-systemd.sh` → `sudo ./setup-nginx.sh <your-domain> --email=you@<your-domain>`;
  ship updates with `sudo ./deploy.sh` (pull → migrate → build → restart → health-check).
- **Docker Compose:** `docker compose -f docker-compose.stack.yml up --build` (see above).
- **Kubernetes / ArgoCD:** Kustomize manifests in [`platform/deploy/k8s/`](platform/deploy/k8s/).

`platform/deploy/deploy-staging.sh` is only for the legacy layout that serves the dashboard under a
`/cagis` sub-path; do not run it against the root layout.

To publish a compiled endpoint binary (optional), tag a release (`git tag vX.Y.Z && git push origin
vX.Y.Z`) on a repository with GitHub Actions enabled — the `release-binary` workflow builds and
smoke-tests the binary for each platform and attaches it to the GitHub Release. Without one, `install.sh`
uses the Node bundle your server serves.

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

Before opening a PR, please read [`CONTRIBUTING.md`](CONTRIBUTING.md) — it covers the dev setup and the
local test gate every change must pass.

---

## Self-hosting & the signed self-update channel

CAGIS ships endpoint updates through a **signed self-update** channel: the server serves pre-signed bytes
and each client verifies them against a public key pinned at install. The signing **private key is
yours** and stays offline. When you self-host, generate **your own** keypair and ship **your own** public
key. `plugin/hooks/update-key.pub` is the public half of the **upstream CAGIS release-signing key**:
keep it if your endpoints should accept the signed releases published in this repo (`release/update/`);
replace it with your own if you modify the plugin and ship your own builds, since clients accept only
bundles signed by the key they pinned at install:

```bash
# on an offline machine
node scripts/sign-update.mjs --genkey --out update-key          # → update-key.pem (keep OFFLINE) + update-key.pub
cp update-key.pub plugin/hooks/update-key.pub                   # your clients pin THIS key
node scripts/sign-update.mjs --key update-key.pem --out release/update   # sign a release
```

See [`CLAUDE.md`](CLAUDE.md) → *Shipping a plugin update to users (signed self-update)* for the full flow.

---

## Support

- **Questions and how-tos:** start a [GitHub discussion](https://github.com/cagis-ai/cagis/discussions).
- **Bugs and feature requests:** open a [GitHub issue](https://github.com/cagis-ai/cagis/issues).
- **Anything private:** email **[admin@cagis.ai](mailto:admin@cagis.ai)**.

CAGIS is self-hosted and fully open source — there is no paid edition and no hosted service.

## Security

Found a vulnerability? **Please do not open a public issue.** See [`SECURITY.md`](SECURITY.md) for
responsible disclosure — report privately to **[admin@cagis.ai](mailto:admin@cagis.ai)**.

## License

CAGIS is licensed under the **GNU Affero General Public License v3.0** — see [`LICENSE`](LICENSE). In
short: you may use, study, modify, and self-host it freely, but if you run a **modified** version as a
network service to others, you must make your modified source available to those users. Internal
self-hosting is unaffected.

**Trademark:** the code is open source; the **"CAGIS"** name and logo are trademarks of AstroLabs — a fork
must use a different name and branding. See [`NOTICE`](NOTICE).
