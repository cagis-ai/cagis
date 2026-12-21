# CLAUDE.md — Engineering standards & project guide for CAGIS

CAGIS.ai is a governance / security / cost control plane for AI coding agents (Claude Code, Codex),
deployed to Kubernetes via ArgoCD (GitOps). This file is the source of truth for **how we build here**.
Read it before writing code. The standards below are mandatory, not aspirational.

---

## 1. Test-Driven Development — write the test FIRST (mandatory)

**Always follow TDD. Write the failing test before the implementation.** No production code is written
without a test that fails first.

**The loop (red → green → refactor):**
1. **Red** — write a test that expresses the desired behavior. Run it; watch it FAIL for the right reason
   (the behavior is missing, not a typo). A test that has never failed proves nothing.
2. **Green** — write the *minimum* code to make it pass. Run the suite; it goes green.
3. **Refactor** — clean up implementation and test with the suite green; re-run after every change.

**Rules:**
- A bug fix starts with a test that reproduces the bug (fails before the fix, passes after). Commit that
  test in the same change — it is the regression guard.
- A new endpoint/function/component starts with its test. If you cannot write the test, the behavior
  isn't specified yet — specify it first.
- Test **behavior and contracts**, not implementation details. Cover the happy path, the error paths, the
  boundaries (empty, null, zero, max, unicode), and the security-relevant cases (authz, tenancy, injection).
- Never weaken a test to make it pass. If a test is wrong, fix the test deliberately and say why.
- Deterministic tests only — no reliance on wall-clock, network, ordering, or randomness. Seed RNG, inject
  clocks, stub I/O.

**Coverage target: ≥ 90% per suite, measured, individually** (API, unit, UI). Coverage is a floor, not a
goal — 90% of lines with no assertions is worthless. Every test must assert meaningful behavior. Do not
chase the number by testing getters; cover the branches that carry risk.

### How to run the suites

| Suite | Command | Framework |
|-------|---------|-----------|
| **API — unit** (`platform/apps/api`) | `npm run test:api` · coverage: `npm run coverage` | `node --test` + `--experimental-test-coverage` (services mocked) |
| **API — integration** (`platform/apps/api`) | `npm run test:int` | `node --test` boots the REAL app (`createApp`) against a Postgres via the harness in `test/helpers` |
| **Plugin** (`plugin/hooks`) | `npm run test:plugin` · coverage: `npm run coverage:plugin` (repo root) | `node --test` + `--experimental-test-coverage` |
| **Web / UI** (`platform/apps/web`) | `npm run test:e2e` | Playwright end-to-end (real browser drives the real Next.js app; specs in `e2e/`) |

**Integration tests need a Postgres.** Bring one up and point the suite at it:
```
docker run -d --name cagis-db-test -e POSTGRES_USER=cagis -e POSTGRES_PASSWORD=cagis -e POSTGRES_DB=cagis -p 55432:5432 postgres:16
TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis CAGIS_DEV=1 npm run test:int
```
The harness sets `DB_SYNC=1` so the schema is created from the models — the test DB needs no migration, and it may start
empty (the harness serialises schema creation across the parallel test processes with an advisory lock). The role needs
`CREATEDB`: `concurrent-boot.int.test.mjs` creates and drops its own scratch database (the `docker run` user above is a
superuser, so it has it). **First-time web setup:** `npx playwright install chromium` (downloads the browser once).

Before opening a PR: all suites green, and coverage ≥ 90% for any area you touched (never let the
number regress).

> **⚠️ CI is DISABLED on this repo — the assistant IS the CI.** GitHub Actions does not run on pushes,
> PRs, or merges to `main` (no check-runs appear; `main` has no branch protection). Nothing external
> validates a change. So whoever makes the change **runs the full gate locally and does not merge on a
> red result** — treat these as mandatory, not optional, and never rely on `gh pr checks` (it will always
> say "no checks", which is *not* a pass):
>
> 1. **Before merging** to `main`, from a clean tree, run the complete gate for the touched areas and
>    confirm every line is green:
>    - `platform/apps/api`: `npx tsc` (build clean) → `npm run test:api` (unit) → integration against a
>      Postgres on `:55432` (`TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis CAGIS_DEV=1
>      node --test test/integration/*.int.test.mjs`, or the specific files you touched).
>    - `platform/apps/web`: `npx tsc --noEmit`.
> 2. **After merging** to `main`, re-run the same gate on the merged `main` (a clean merge can still be
>    incoherent) and confirm green before calling the work done — this is the check CI would otherwise do.
> 3. If any suite is red, the change is **not** done: fix it (or revert the merge) before moving on.
>
> This gate is the ONLY thing standing between a bug and `main`. Deploy is a separate operator step
> (§7) — merging does not ship, and no pipeline will catch what the local run missed.

---

## 2. Exception handling

- **Fail loud by default; fail safe only where documented.** Do not swallow errors silently. Every
  `catch` either (a) handles the error meaningfully, (b) re-throws with added context, or (c) is an
  explicitly-commented best-effort path (telemetry, fire-and-forget beacons) — and those still `.catch(()
  => {})` *deliberately*, never by accident.
- **Security paths fail CLOSED.** Gate/policy/auth: an unresolved or errored decision denies, never allows.
- **Best-effort paths fail OPEN and never block the user.** Inventory, usage beacons, and telemetry must
  never throw into the request path or break a hook/session. Wrap them, log at `debug`, move on.
- **Validate at the boundary.** Coerce and bound every external input (`String(x).slice(...)`, numeric
  clamps, enum allow-lists). Never trust the request body for identity — derive org/user from the token.
- **No partial writes.** Multi-step DB mutations run in a transaction (`BEGIN`/`COMMIT`/`ROLLBACK`).
- Catch narrowly. Don't wrap a 50-line block in one `try` that hides which call failed.

## 3. Error messages

- **Actionable and specific**: say *what* went wrong and *how to fix it* — `"org required"` →
  `"org required: pass ?org=<id> or authenticate as a tenant admin"`. Never a bare `"error"` or a stack
  trace as the user-facing message.
- **Never leak secrets or internals** in a message returned to a client: no tokens, connection strings,
  raw SQL, or file paths. Redact before it leaves the process (see the DLP redaction helpers).
- **Match the audience**: API responses use the right HTTP status + a stable machine-readable code; hook
  output guides the human at the terminal; SIEM/webhook payloads are structured, redacted, and typed.
- Errors are data — one shape, logged and returned consistently.

## 4. Logging, tracing & debuggability

Instrument so a failure can be diagnosed from logs alone, without a repro.

- **Levels**: `error` (needs attention), `warn` (recovered/degraded), `info` (state transitions —
  boot, deploy, config change), `debug` (developer detail — off in prod by default), `trace` (verbose
  step-by-step). Respect `LOG_LEVEL` / `CAGIS_DEBUG`; never log at `info` what belongs at `debug`.
- **Structured**, not string-concat: log an object with a stable event name + fields (orgId, sessionId,
  toolName, decision, latencyMs, outcome). Include a **correlation id** (session id / request id) on every
  line so a trajectory can be reconstructed across services.
- **Never log secrets or PII** — tokens, passwords, prompt/response bodies, raw tool args. Log the
  *metadata* (a detector name, a match count), never the value. The DLP redaction pass exists for exactly
  this; keep it in front of anything that leaves the box.
- Log the **decision and the why** at governance points (allow/deny + matched rule), and time the hot
  paths (`latencyMs`) so regressions are visible.
- On error: log once, at the boundary that owns the recovery, with enough context to act — not at every
  frame on the way up.

---

## 5. Project map & conventions

- **API** — NestJS + Sequelize (Postgres) at `platform/apps/api`. Models map to existing snake_case tables
  (`models.ts`, `underscored: true`). Org-scope EVERY query. Migrations are idempotent SQL in
  `platform/deploy/migrate.sql` (`CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`), applied by a
  migrate step on every rollout — additive only, never destructive.
- **Web** — Next.js (app router) at `platform/apps/web`. Server components by default; `"use client"` only
  where needed. Dashboard reads go through `apiJson`.
- **Plugin / hooks** — dependency-free Node `.mjs` at `plugin/hooks`, dispatched by `cagis-bin.mjs`. Hooks
  are **best-effort and must never block a session**. Three parity points must stay in sync for any hook
  change: `cagis-bin.mjs` (dispatch), `plugin/.claude-plugin/plugin.json` (Claude Code config), and
  `buildHooksConfig()` in `cagis.mjs` (what `cagis install` writes). There is a parity test — keep it green.
- **Shipping a plugin change to users** — plugin code runs from each user's `~/.cagis/cli`, so a change reaches
  installed users ONLY through the **signed self-update** release, never by merging to `main` on its own. After
  ANY change to `plugin/hooks/*.mjs`: **bump `plugin/.claude-plugin/plugin.json` version, sign a release offline,
  and publish it to `CAGIS_UPDATE_DIR`** — full steps in §7 → *Shipping a plugin update to users*.
- **First-party instrumentation** — usage/adoption features are built on CAGIS's own hooks + OTLP, NOT the
  claude.ai Enterprise Analytics connector (most customers aren't on Enterprise plans). Keep the connector
  as optional enrichment, never a dependency.
- **Tamper-evident chains** — approvals + audit are HMAC hash-chained (`common/chain.ts`). Never write a
  chained row without a valid `seq`/`prevHash`/`rowHash` + head anchor, or verify will (correctly) fail.

## 6. Definition of done (per change)

1. Test written first, fails, then passes; suite green; coverage ≥ 90% for the touched area.
2. Exceptions handled per §2, messages per §3, logging per §4.
3. `tsc` clean (API + web). Lint/format consistent with the surrounding code.
4. Adversarial self-review: authz/tenancy, injection, edge cases, regression risk, no scope creep.
5. Conventional-commit message; PR describes what + why + how it was validated.
6. **Local gate is green (CI is disabled — see §1): the full build + unit + integration + web `tsc` pass
   locally BEFORE merge, and are re-run on `main` AFTER merge.** No red suite is ever merged or left on `main`.

## 7. Deploy — three supported modes

CAGIS ships **one image / one codebase** deployable three ways. Keep all three working; a change to how a
service boots, its env, ports, migrations, or seeding must be reflected in **all three** (and in the env
matrix below). Full runbook: [`platform/DEPLOY.md`](platform/DEPLOY.md).

**Services & ports** (same everywhere): API `8091` · web `8090` · MCP gateway `8092` (optional) ·
LLM gateway `8093` (optional) · Postgres `5432` (docker-compose maps `55432`). The gateways are stateless
proxies that only call the API — optional add-ons, not required for core function.

**Schema comes from `platform/deploy/migrate.sql`** (idempotent `CREATE … IF NOT EXISTS` / `ADD COLUMN IF
NOT EXISTS`) — never from `synchronize` in prod. Every mode applies it on the way up. `DB_SYNC=1` (Sequelize
sync from models) is a fresh-DB/compose convenience only.

### Mode A — shell / systemd (single host, no ArgoCD)

The scripted lifecycle (all idempotent; details in each script's `--help`):

| Step | Command | Does |
|------|---------|------|
| Provision a **bare** server | `sudo ./provision.sh` | installs Node 22, PostgreSQL 16, nginx, a `cagis` service user (apt/dnf/brew) |
| Install the app | `./setup.sh` | writes `apps/api/.env` (generates secrets **once**), `npm ci`, **db-init** (create role/db + migrate), builds api+web, seeds admin |
| Initialize the DB only | `./db-init.sh` | ensure server → create role/db if missing (superuser: `sudo -u postgres`, or `PSQL_SUPERUSER_URL`) → apply migrations |
| Seed | `./seed.sh` · `./seed.sh --demo` | first org+admin (idempotent) · full "Demo Corp" tenant (needs the API built) |
| Run (dev) | `./start.sh` | **always** re-applies migrations, then API + web; `--seed`/`--demo`/`--gateways` opt-in |
| Run (server) | `sudo platform/deploy/systemd/install-systemd.sh` | render+enable `cagis-api`, `cagis-web` units (`--gateways` for the rest) |
| Front door + TLS | `sudo ./setup-nginx.sh <domain> --email=…` | single-origin nginx vhost + Let's Encrypt cert + sets `NEXT_PUBLIC_API_URL`/`SSO_*` (rebuild web after) |
| **Deploy updates** | `sudo ./deploy.sh` | pull → migrate → build api+web → chown → restart systemd units → health-check (`--api-only`/`--web-only`/`--deps`) |
| Bound log disk | `sudo ./setup-logs.sh` | cap the systemd journal + rotate `.run/*.log` + reclaim space (small disks) |
| Stop | `./stop.sh` (`--db` also stops docker PG) | stop api, web, gateways |

**Super-admin login:** with `CAGIS_SUPERADMIN=1` (default in `.env.example`) the API creates a platform
`super_admin` **once** and prints its login to the journal on **every** restart (`journalctl -u cagis-api`);
the password is generated once, saved to `apps/api/.superadmin.json` (chmod 600, gitignored), and **not**
rotated on restart (`CAGIS_SUPERADMIN_RESET=1` to change it). See `src/ensure-superadmin.ts`.

Secrets (`SESSION_SECRET`, `CAGIS_GATEWAY_SECRET`, `CAGIS_CHAIN_KEY`) are generated **once** into
`apps/api/.env` by `setup.sh` and must stay **stable** (`CAGIS_CHAIN_KEY` keys the audit chain — rotating it
after rows are chained fails verify). Reverse proxy + TLS is scripted by `setup-nginx.sh` (single origin:
web `/`, API `/api`; canonical config `platform/deploy/nginx/cagis.conf`, details DEPLOY.md §6).
Running as **root** works (drop the `sudo` prefixes); `db-init` reaches the local `postgres` superuser via
`sudo`/`runuser`/`su`, and the systemd services still run as the unprivileged `cagis` user.

### Mode B — Docker Compose (whole stack, one command)

```
# one time: stable secrets in a root .env (Compose reads it automatically; gitignored). Never generate them
# inline on `up` — a new SESSION_SECRET on the next run breaks decryption and the audit chain.
grep -q '^SESSION_SECRET=' .env 2>/dev/null || printf 'SESSION_SECRET=%s\nCAGIS_GATEWAY_SECRET=%s\nCAGIS_CHAIN_KEY=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >> .env
docker compose -f docker-compose.stack.yml up --build
```
One image runs all four services + nginx + Postgres, reachable at `http://localhost:8080` (dashboard `/`,
API `/api`). The api container applies `migrate.sql` on **every boot** (`migrate.js && exec main.js`), so an
in-place upgrade gets new columns; a fresh DB is also bootstrapped by `DB_SYNC=1` and starts with **no org/user**. The
compose Postgres publishes **no host port**, so seed from *inside* the api container (it has `scripts/`,
`pg`, and `DATABASE_URL` set):
```
docker compose -f docker-compose.stack.yml exec api node scripts/seed-admin.mjs
```
`docker-compose.yml` (no `.stack`) is the **DB-only** local-dev Postgres (mapped to host `55432`, so the
host-side `./setup.sh` / `./seed.sh` target that one).

### Mode C — Kubernetes / GitOps (ArgoCD) — publishing ≠ deploying

Manifests in [`platform/deploy/k8s/`](platform/deploy/k8s/): one image, a **migrate** initContainer + admin-seed
Job (+ optional `DEMO_SEED=1` demo Job), `chain-key-bootstrap` (creates `CAGIS_CHAIN_KEY` once, in-cluster),
Services + ingress. Merging to `main` builds + pushes the image and auto-pins the immutable `sha-<commit>`
tag into `platform/deploy/k8s/kustomization.yaml`; ArgoCD reconciles that. **A deploy is only real once**
`curl -s https://cagis.example.com/api/healthz | jq .commit` returns the merged short SHA — never claim
"deployed" without that check.

### Shipping a plugin update to users (signed self-update)

Plugin code (`plugin/hooks/*.mjs`) reaches installed users through the **signed self-update** channel, NOT the
image deploy — the operative hooks run from each user's `~/.cagis/cli`. The private signing key is
**offline / hardware only** (never in CI or on the server); the server serves pre-signed bytes and each client
verifies them against the public key pinned at `~/.cagis/update-key.pub` (fail-closed on bad sig / sha mismatch /
not-newer / unsafe filename).

**After ANY change to `plugin/hooks/*.mjs`, per release:**
1. **Bump the version** in `plugin/.claude-plugin/plugin.json` (the API advertises it via `/v1/plugin/version`).
2. **On the offline signing machine**, run `node scripts/sign-update.mjs --key <private.pem> --out release/update`
   → the signed **manifest** (version + sha256 + ed25519 signature) and **bundle** (the plugin files).
3. **Commit `release/update/` and push** — they are PUBLIC signed bytes (the private key never leaves the offline
   machine), so they distribute via git. No manual scp.
4. **On the server:** `git pull && sudo ./deploy.sh` copies the committed artifacts into `CAGIS_UPDATE_DIR`
   and restarts. Done — machines self-update on their next SessionStart.

The public verifier key ships in `plugin/hooks/update-key.pub` and is pinned by `cagis install`. Bootstrap: the
first key-carrying plugin version must reach machines once via the normal install channel (marketplace update /
`cagis install` from the updated source / MDM) before self-update takes over. Bare `cagis install` run from the
stale `~/.cagis/cli` is a self-copy no-op — install from a source that has the new code.

**Zero-touch fleet enrollment** (no `cagis install` per machine): push managed settings that add the marketplace,
enable the plugin, and turn on auto-enroll — then the plugin's SessionStart hook self-heals on first run (wire
settings.json for CLI+desktop, pin the key), and signed self-update carries every release after that.
```json
{ "extraKnownMarketplaces": { "cagis": { "source": { "source": "github", "repo": "<owner>/cagis" }, "autoUpdate": true } },
  "enabledPlugins": { "cagis@cagis": true },
  "env": { "CAGIS_AUTO_ENROLL": "1" } }
```
Note: `cagis install` disables the plugin (`enabledPlugins:false`) so settings.json is the single hook source
(plugin hooks don't run in the desktop app; settings.json hooks do) — the marketplace delivers the FIRST version
that self-heals, then the settings.json/`~/.cagis/cli` path + self-update take over.

### Env matrix (mandatory unless noted)

| Var | API | Gateways | Notes |
|-----|-----|----------|-------|
| `DATABASE_URL` | ✓ | — | postgres conn; role/db created by `db-init.sh` on a bare server |
| `SESSION_SECRET` | ✓ (fail-closed) | — | signs sessions + AES-encrypts secrets at rest; API refuses to boot weak in prod |
| `CAGIS_GATEWAY_SECRET` | if gateways | ✓ | shared secret the gateways present to the API |
| `CAGIS_CHAIN_KEY` | recommended | — | keys the tamper-evident audit chain; falls back to `SESSION_SECRET`; keep **stable** |
| `API_PORT` / `API_HOST` | opt | — | default `8091` / `127.0.0.1` (set `0.0.0.0` in containers, firewall it) |
| `PORT` / `CAGIS_API_BASE` | — | ✓ | gateway port + where it reaches the API |
| `NEXT_PUBLIC_API_URL` | web build | — | public API URL **baked into the web at build time** — rebuild web after changing (`setup-nginx.sh` sets it) |
| `NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION` / `NEXT_PUBLIC_BING_SITE_VERIFICATION` | web build (opt) | — | search-console ownership tokens (the bare token, not the whole `<meta>` tag) rendered into the public site's `<head>` — only for whoever operates the public site; unset ⇒ no tag. Baked at build time; a malformed value is dropped with a warning (`lib/seo.ts`) |
| `SSO_REDIRECT_BASE` / `SSO_WEB_BASE` | if SSO | — | public API + web base for OIDC/SAML redirects (`setup-nginx.sh` sets them) |
| `DB_SYNC=1` | opt | — | fresh-DB/compose schema bootstrap only; prod uses `migrate.sql` |
| `CAGIS_UPDATE_DIR` | opt | — | dir of signed self-update artifacts the API serves (`/v1/plugin/manifest` + `/bundle`); empty ⇒ no update offered. Sign offline (`scripts/sign-update.mjs`) — the key never lives on the server |
| `CAGIS_UPDATE_PUBKEY` | opt | — | override the shipped `plugin/hooks/update-key.pub` that `cagis install` pins as the self-update verifier (must parse as an ed25519 public key, else nothing is pinned and self-update stays inactive) |
| `CAGIS_AUTO_ENROLL` | opt | — | `1` → the SessionStart hook self-heals governance from the marketplace-delivered plugin (wire settings.json + pin the key) WITHOUT a manual `cagis install`. Off by default (auto-modifying a user's settings is opt-in). Set fleet-wide via managed settings for hands-off enrollment; also settable as config `autoEnroll: true` |
