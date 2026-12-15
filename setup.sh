#!/usr/bin/env bash
# CAGIS.ai — FIRST-TIME local setup. Run once after cloning.
#
#   ./setup.sh
#
# What it does (idempotent — safe to re-run; never overwrites an existing .env):
#   1. checks prerequisites (node, npm, and docker OR a reachable Postgres)
#   2. writes platform/apps/api/.env  (from .env.example, with freshly generated secrets)
#   3. writes platform/apps/web/.env.local  (points the web app at the local API)
#   4. installs dependencies (npm workspaces: api + web)
#   5. starts Postgres (docker compose) and applies platform/deploy/migrate.sql
#   6. builds the API and the web app
#   7. seeds a first org + admin so you can log in right away (idempotent; --no-seed to skip)
#
# After this, use ./start.sh to run the stack and ./stop.sh to stop it.
#
# Seed overrides (optional): SEED_ORG, SEED_USERNAME, SEED_EMAIL, SEED_PASSWORD.

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/scripts/stack-lib.sh"

SEED="${SEED:-1}"
for arg in "$@"; do
  case "$arg" in
    --no-seed) SEED=0 ;;
    -h|--help) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done

say "CAGIS.ai first-time setup"

# 1) prerequisites -----------------------------------------------------------
need node || die "Node.js is required (>= 22.12). On a fresh server run  sudo ./provision.sh  first (installs Node, PostgreSQL, nginx); or install Node yourself, then re-run ./setup.sh"
need npm  || die "npm is required. Install Node.js (bundles npm) — e.g.  sudo ./provision.sh  — then re-run ./setup.sh"
NODE_OK="$(node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.stdout.write((a>22||(a===22&&b>=12))?"1":"0")')"
[ "$NODE_OK" = 1 ] || warn "Node $(node -v) detected; the CAGIS API needs >= 22.12 and will not start on older releases. Continuing with setup — upgrade Node (e.g.  sudo ./provision.sh ) before ./start.sh."
need psql || need docker || warn "no 'psql' and no docker found — the DB step needs one. Run  sudo ./provision.sh  (installs PostgreSQL + client), or install the postgres client, or run the DB via docker compose."
gen_secret() { node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))'; }

mkdir -p "$RUN_DIR"

# 2) API .env ----------------------------------------------------------------
if [ -f "$API_ENV" ]; then
  ok "Keeping existing $API_ENV"
else
  [ -f "$API_ENV_EXAMPLE" ] || die "$API_ENV_EXAMPLE missing — cannot template the API .env"
  # DATABASE_URL: the .env.example default is the docker compose DB on :55432. A NATIVE Postgres (from
  # ./provision.sh) listens on :5432 — if one is up, point DATABASE_URL there with a freshly generated role
  # password (db-init creates the role with it), so a fresh server doesn't accidentally start a second
  # docker Postgres. No native server → keep the compose default so local/docker dev still works.
  DB_URL_LINE=""
  if command -v pg_isready >/dev/null 2>&1 && pg_isready -h 127.0.0.1 -p 5432 -q 2>/dev/null; then
    DB_URL_LINE="postgres://cagis:$(gen_secret)@127.0.0.1:5432/cagis"
    say "Native PostgreSQL detected on :5432 — DATABASE_URL will point there (generated role password)"
  fi
  say "Writing $API_ENV (generating SESSION_SECRET + CAGIS_GATEWAY_SECRET + CAGIS_CHAIN_KEY)"
  tmp="$(mktemp)"
  # Copy the example but replace the placeholder secrets with real random values. CAGIS_CHAIN_KEY is
  # generated DISTINCT from SESSION_SECRET (it keys the tamper-evident audit chain) and — because this
  # .env is never overwritten on a re-run — stays STABLE, which the chain requires. One-time by design.
  sed -e "s|^SESSION_SECRET=.*|SESSION_SECRET=$(gen_secret)|" \
      -e "s|^CAGIS_GATEWAY_SECRET=.*|CAGIS_GATEWAY_SECRET=$(gen_secret)|" \
      -e "s|^CAGIS_CHAIN_KEY=.*|CAGIS_CHAIN_KEY=$(gen_secret)|" \
      "$API_ENV_EXAMPLE" > "$tmp"
  [ -n "$DB_URL_LINE" ] && { sed -i.bak "s|^DATABASE_URL=.*|DATABASE_URL=$DB_URL_LINE|" "$tmp" && rm -f "$tmp.bak"; }
  mv "$tmp" "$API_ENV"
  chmod 600 "$API_ENV"   # contains secrets + the DB password — owner-only
  ok "wrote $API_ENV (chmod 600)${DB_URL_LINE:+ — DATABASE_URL → native Postgres on :5432}"
fi

# 2b) Signed self-update artifacts dir — if CAGIS_UPDATE_DIR is set in the API .env (opt-in), create it so
# a release-signed manifest.json + bundle.json (produced OFFLINE by scripts/sign-update.mjs) can be dropped
# in for the /v1/plugin/manifest + /bundle endpoints. Absent ⇒ the endpoints simply offer no update, so this
# never breaks a deploy. Best-effort.
UPD_DIR="$(grep -aE '^[[:space:]]*CAGIS_UPDATE_DIR=' "$API_ENV" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '[:space:]')"
if [ -n "$UPD_DIR" ]; then
  mkdir -p "$UPD_DIR" 2>/dev/null || say "note: create CAGIS_UPDATE_DIR ($UPD_DIR) manually"
  if [ -f "$ROOT/release/update/manifest.json" ] && [ -f "$ROOT/release/update/bundle.json" ]; then
    cp -f "$ROOT/release/update/manifest.json" "$ROOT/release/update/bundle.json" "$UPD_DIR/" 2>/dev/null \
      && ok "published signed self-update → $UPD_DIR" || say "note: could not publish into $UPD_DIR"
  else
    ok "self-update artifacts dir ready: $UPD_DIR (no committed release artifacts yet)"
  fi
fi

# 3) web .env.local ----------------------------------------------------------
if [ -f "$WEB_ENV" ]; then
  ok "Keeping existing $WEB_ENV"
else
  say "Writing $WEB_ENV"
  printf '# Local dev: point the web app at the local API.\nNEXT_PUBLIC_API_URL=http://127.0.0.1:%s\n' "$API_PORT" > "$WEB_ENV"
  ok "wrote $WEB_ENV  (NEXT_PUBLIC_API_URL=http://127.0.0.1:$API_PORT)"
fi

# 4) dependencies ------------------------------------------------------------
say "Installing dependencies (npm workspaces: api + web)"
if [ -f "$PLATFORM/package-lock.json" ]; then
  ( cd "$PLATFORM" && npm ci --no-audit --no-fund ) \
    || { warn "'npm ci' failed (lockfile drift?) — falling back to 'npm install'"; ( cd "$PLATFORM" && npm install --no-audit --no-fund ); }
else
  ( cd "$PLATFORM" && npm install --no-audit --no-fund )
fi
# Record the installed lockfile hash so deploy.sh only reinstalls when deps actually change (it auto-detects
# a drift between this stamp and platform/package-lock.json). Keep this in sync with deploy.sh's stamp.
if [ -f "$PLATFORM/package-lock.json" ]; then
  { sha256sum "$PLATFORM/package-lock.json" 2>/dev/null || shasum -a 256 "$PLATFORM/package-lock.json" 2>/dev/null; } | awk '{print $1}' > "$RUN_DIR/.deps-lock.sha" 2>/dev/null || true
fi
ok "dependencies installed"

# 5) database: ensure server + role + database, then migrate --------------------
# db_init creates the role/database if they don't exist yet (bare native Postgres needs a superuser
# connection — sudo -u postgres, or PSQL_SUPERUSER_URL); on docker/an existing DB it just migrates.
db_init

# 6) build -------------------------------------------------------------------
say "Building API (tsc)"
( cd "$PLATFORM" && npm --workspace @cagis/api run build ) || die "API build failed"
ok "API built"
say "Building web (next build) — this can take a minute"
# copy-installer first: it publishes plugin/install.sh as /install.sh (a bare `next build` skips it → 404).
( cd "$WEB_DIR" && npm run --silent copy-installer && npx --no-install next build ) || die "web build failed"
ok "web built"

# 7) seed first org + admin --------------------------------------------------
if [ "$SEED" = 1 ]; then
  say "Seeding first org + admin (idempotent)"
  DATABASE_URL="$(database_url)" node "$STACK_LIB_DIR/seed-admin.mjs" \
    || warn "seed step failed — run it later:  DATABASE_URL=… node scripts/seed-admin.mjs"
else
  ok "Skipping admin seed (--no-seed)"
fi

printf '\n%s✓ setup complete%s\n\n' "$c_g" "$c_0"
cat <<EOF
Next steps:
  ${c_b}./start.sh${c_0}              start the stack (re-applies migrations, then API + web)
  ${c_b}./start.sh --prod --gateways${c_0}   production-style, incl. the MCP + LLM gateways
  ${c_b}./stop.sh${c_0}               stop the stack

Endpoints once started:
  Web   http://localhost:${WEB_PORT}   (log in with the admin seeded above)
  API   http://127.0.0.1:${API_PORT}/healthz

Other lifecycle scripts:
  ${c_b}./db-init.sh${c_0}    (re-)create the role/db + apply migrations     ${c_b}./seed.sh --demo${c_0}    seed the demo tenant
Run as a service (server): ${c_b}$([ "$(id -u)" -eq 0 ] || printf 'sudo ')platform/deploy/systemd/install-systemd.sh${c_0}  — see platform/DEPLOY.md.
EOF
