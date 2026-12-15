#!/usr/bin/env bash
# Shared config + helpers for the local CAGIS.ai dev stack (setup.sh / start.sh / stop.sh).
# Sourced by those scripts — not meant to be run directly.
#
# The stack: Postgres (docker compose, :55432) → API (@cagis/api, :8091) → Web (@cagis/web, :8090).
# Migrations are the idempotent platform/deploy/migrate.sql, applied the same way deploy-staging.sh
# applies them on the server: psql "$DATABASE_URL" -f migrate.sql.

set -euo pipefail

# --- paths (this lib lives in <root>/scripts/) ---
STACK_LIB_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)"
ROOT="$(cd -- "$STACK_LIB_DIR/.." && pwd)"
PLATFORM="$ROOT/platform"
API_DIR="$PLATFORM/apps/api"
WEB_DIR="$PLATFORM/apps/web"
API_ENV="$API_DIR/.env"
API_ENV_EXAMPLE="$API_DIR/.env.example"
WEB_ENV="$WEB_DIR/.env.local"
MIGRATE_SQL="$PLATFORM/deploy/migrate.sql"
COMPOSE="$ROOT/docker-compose.yml"
RUN_DIR="$ROOT/.run"   # pidfiles + script-managed logs (gitignored)

# --- pretty output ---
if [ -t 1 ]; then c_b=$'\033[34m'; c_g=$'\033[32m'; c_r=$'\033[31m'; c_y=$'\033[33m'; c_d=$'\033[2m'; c_0=$'\033[0m'
else c_b=''; c_g=''; c_r=''; c_y=''; c_d=''; c_0=''; fi
say()  { printf '%s==>%s %s\n' "$c_b" "$c_0" "$*"; }
ok()   { printf '  %s✓%s %s\n'  "$c_g" "$c_0" "$*"; }
warn() { printf '  %s!%s %s\n'  "$c_y" "$c_0" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$c_r" "$c_0" "$*" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1; }

# value of KEY= in env FILE (quotes stripped); empty if file/key absent. Never fails under `set -e`.
env_val() { { [ -f "$1" ] && grep -E "^$2=" "$1" | head -1 | cut -d= -f2- | tr -d '"'; } || true; }

# --- ports (env override wins; else the API's own .env; else the repo defaults) ---
API_PORT="${API_PORT:-$(env_val "$API_ENV" API_PORT)}"; API_PORT="${API_PORT:-8091}"
WEB_PORT="${WEB_PORT:-8090}"

database_url() {
  local u; u="$(env_val "$API_ENV" DATABASE_URL)"
  [ -n "$u" ] || die "DATABASE_URL not set in $API_ENV — run ./setup.sh first."
  printf '%s' "$u"
}
# host / port out of a postgres://user:pass@host:port/db URL
_db_hp() { local hp="${1#*@}"; hp="${hp%%/*}"; printf '%s' "${hp%%\?*}"; }
db_host() { local hp; hp="$(_db_hp "$1")"; printf '%s' "${hp%%:*}"; }
db_port() { local hp; hp="$(_db_hp "$1")"; case "$hp" in *:*) printf '%s' "${hp##*:}";; *) printf '5432';; esac; }

# TCP reachability with no external deps (bash /dev/tcp).
tcp_open() { (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null && exec 3>&-; }
db_reachable() { local u; u="$(database_url)"; tcp_open "$(db_host "$u")" "$(db_port "$u")"; }

# Bring Postgres up. If the DATABASE_URL host already answers (e.g. a native Postgres), use it as-is;
# otherwise start the docker compose `db` service and wait for it.
ensure_db() {
  local u host port; u="$(database_url)"; host="$(db_host "$u")"; port="$(db_port "$u")"
  if db_reachable; then ok "Postgres reachable on $host:$port"; return; fi
  need docker || die "Postgres not reachable on $host:$port and docker is not installed.
  Start Postgres yourself, or install Docker so 'docker compose up' can run it."
  say "Starting Postgres (docker compose)"
  ( cd "$ROOT" && docker compose up -d )
  local i; for i in $(seq 1 30); do db_reachable && { ok "Postgres up on $host:$port"; return; }; sleep 1; done
  die "Postgres did not become reachable on $host:$port"
}

# Apply the idempotent migrations. Prefer a host psql; fall back to the docker db container's psql
# so this works even without libpq installed on the host.
apply_migrations() {
  local u; u="$(database_url)"
  [ -f "$MIGRATE_SQL" ] || die "migrate.sql not found at $MIGRATE_SQL"
  say "Applying DB migrations (idempotent — safe to re-run)"
  if need psql; then
    psql_conn "$u" -v ON_ERROR_STOP=1 -q -f "$MIGRATE_SQL"
  elif need docker && [ -n "$(cd "$ROOT" && docker compose ps -q db 2>/dev/null)" ]; then
    docker compose -f "$COMPOSE" exec -T db psql -U cagis -d cagis -v ON_ERROR_STOP=1 -q < "$MIGRATE_SQL"
  else
    die "Can't apply migrations: no 'psql' on PATH and no docker 'db' container.
  Install the postgres client (libpq), e.g. 'brew install libpq', or run the DB via docker compose."
  fi
  ok "migrations applied"
}

wait_http() { # url [tries]
  local i; for i in $(seq 1 "${2:-40}"); do curl -fsS -o /dev/null "$1" 2>/dev/null && return 0; sleep 1; done
  return 1
}
pid_alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }

# ─────────────────────────────────────────────────────────────────────────────
# Deploy-lifecycle helpers (db-init, seeding, optional gateways). Used by db-init.sh,
# seed.sh, setup.sh and start.sh for the shell/systemd server path — see DEPLOY.md and
# CLAUDE.md §7. Everything here is idempotent and safe to re-run.
# ─────────────────────────────────────────────────────────────────────────────

# The two optional gateways: stateless proxies that only call the API (no DB), one Node runtime, zero deps.
MCP_GW_DIR="$PLATFORM/services/mcp-gateway"
LLM_GW_DIR="$PLATFORM/services/llm-gateway"
MCP_PORT="${MCP_PORT:-8092}"
LLM_PORT="${LLM_PORT:-8093}"
SEED_ADMIN_SCRIPT="$STACK_LIB_DIR/seed-admin.mjs"
SEED_DEMO_SCRIPT="$STACK_LIB_DIR/seed-demo.mjs"

# --- DATABASE_URL parsing: user / password / dbname (host/port already covered above) ---
# postgres://user:pass@host:port/dbname?params  — pass may be empty. Values are percent-DECODED (libpq and
# Sequelize both decode the URI), so a password like p%40ss resolves to the same 'p@ss' the app connects
# with — otherwise db-init would create a role with the wrong (still-encoded) password.
urldecode() { printf '%b' "${1//%/\\x}"; }                              # %40 → @ ; leaves plain text intact
_db_userinfo() { local r="${1#*://}"; printf '%s' "${r%%@*}"; }         # user[:pass] (raw)
_db_pass_raw() { local ui; ui="$(_db_userinfo "$1")"; case "$ui" in *:*) printf '%s' "${ui#*:}";; *) printf '';; esac; }
db_user() { local ui; ui="$(_db_userinfo "$1")"; urldecode "${ui%%:*}"; }
db_pass() { urldecode "$(_db_pass_raw "$1")"; }
db_name() { local p="${1#*://}"; p="${p#*/}"; printf '%s' "${p%%\?*}"; }

# Is there a docker-compose `db` service running for this repo?
docker_db() { need docker && [ -n "$(cd "$ROOT" && docker compose ps -q db 2>/dev/null)" ]; }

# Run host psql with the DB password moved OUT of argv into PGPASSWORD. On Linux /proc/<pid>/cmdline (what
# `ps` reads) is world-readable but /proc/<pid>/environ is 0600 — so a co-tenant can't scrape the password
# from the process list during the brief connect. PGPASSWORD gets the DECODED password (libpq wants it raw).
psql_conn() { # <url> [psql args...]
  local url="$1"; shift
  local raw dec stripped
  raw="$(_db_pass_raw "$url")"; dec="$(db_pass "$url")"
  if [ -n "$raw" ]; then stripped="${url/:$raw@/@}"; else stripped="$url"; fi   # drop ":pass" before @
  PGPASSWORD="$dec" psql "$stripped" "$@"
}

# Can we already authenticate to the APP database with the configured credentials? (A reachable server
# whose role/db don't exist yet fails this — that's the signal db_init uses to bootstrap them.)
app_db_ready() {
  local u; u="$(database_url)"
  if need psql; then psql_conn "$u" -tAc 'SELECT 1' >/dev/null 2>&1
  elif docker_db; then
    # the compose db is created from POSTGRES_USER/DB=cagis, so app creds work by construction
    docker compose -f "$COMPOSE" exec -T db psql -U cagis -d cagis -tAc 'SELECT 1' >/dev/null 2>&1
  else return 1; fi
}

# Run psql AS THE postgres OS user (peer-auth superuser). Works for a sudo user AND when you are already
# root without sudo installed (root uses runuser/su — no password needed). SQL comes on stdin; -v args pass
# through. This is the path a fresh NATIVE Postgres needs to create the app role/db the first time.
_psql_as_postgres() {
  if need sudo; then sudo -u postgres psql -v ON_ERROR_STOP=1 -q "$@"
  elif [ "$(id -u)" -eq 0 ] && need runuser; then runuser -u postgres -- psql -v ON_ERROR_STOP=1 -q "$@"
  elif [ "$(id -u)" -eq 0 ] && need su; then
    local cmd="psql -v ON_ERROR_STOP=1 -q" a; for a in "$@"; do cmd="$cmd $(printf '%q' "$a")"; done
    su -s /bin/sh postgres -c "$cmd"          # stdin (the SQL heredoc) is passed through to psql
  else return 1; fi
}
# True when we can obtain a peer-auth superuser: the postgres OS user exists AND we have a way in
# (sudo, or root+runuser/su). Decided BEFORE running so a psql SQL error never mis-routes to the fallback.
can_be_postgres() { id postgres >/dev/null 2>&1 && { need sudo || { [ "$(id -u)" -eq 0 ] && { need runuser || need su; }; }; }; }

# A Postgres SUPERUSER connection, needed ONLY to create the role/database on a bare native server.
# Order: explicit PSQL_SUPERUSER_URL → the local `postgres` OS user (sudo / root via runuser|su) → the
# docker db container's superuser. Reads SQL from stdin; extra args (e.g. -v k=v) pass through.
superuser_psql() {
  if [ -n "${PSQL_SUPERUSER_URL:-}" ]; then
    psql_conn "$PSQL_SUPERUSER_URL" -v ON_ERROR_STOP=1 -q "$@"
  elif can_be_postgres; then
    _psql_as_postgres "$@"
  elif docker_db; then
    docker compose -f "$COMPOSE" exec -T db psql -U cagis -v ON_ERROR_STOP=1 -q "$@"
  else
    local u d; u="$(db_user "$(database_url)")"; d="$(db_name "$(database_url)")"
    die "no Postgres SUPERUSER connection available to create role '$u' / database '$d'. Provide one:
    • PSQL_SUPERUSER_URL=postgres://postgres:…@host:port/postgres ./db-init.sh   (a superuser conn), or
    • run on the DB host where the 'postgres' OS user exists (root, or a sudo user), or
    • run the DB via docker compose (auto-creates the role+db).
  Or create them by hand (see DEPLOY.md §1), then re-run:
    psql -U postgres -c \"CREATE ROLE $u LOGIN PASSWORD '…'\" -c \"CREATE DATABASE $d OWNER $u\""
  fi
}

# Create the role + database named in DATABASE_URL, idempotently, via a superuser connection. Uses psql
# -v + quote_ident/quote_literal so identifiers/passwords are quoted BY psql (no shell-injection into SQL).
# The password is the DECODED value (db_pass), matching what the app + libpq use.
create_role_db() {
  local u p d; u="$(db_user "$(database_url)")"; p="$(db_pass "$(database_url)")"; d="$(db_name "$(database_url)")"
  [ -n "$u" ] && [ -n "$d" ] || die "could not parse a role/dbname out of DATABASE_URL in $API_ENV"
  say "Ensuring role '$u' + database '$d' exist (superuser connection)"
  superuser_psql -v u="$u" -v p="$p" -v d="$d" <<'SQL'
SELECT 'CREATE ROLE ' || quote_ident(:'u') || ' LOGIN PASSWORD ' || quote_literal(:'p')
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'u')\gexec
SELECT 'CREATE DATABASE ' || quote_ident(:'d') || ' OWNER ' || quote_ident(:'u')
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'d')\gexec
SQL
  ok "role + database ensured"
}

# Full DB init: server up → role/db present → schema migrated. The one entry point for a fresh DB.
db_init() {
  ensure_db                          # server listening (docker up if needed / external verified)
  if app_db_ready; then
    ok "database + role already present"
  elif need psql || docker_db; then  # we have a client that CAN create + verify → bootstrap
    say "App DB not reachable with the configured credentials — bootstrapping the role + database"
    create_role_db
  else
    # No psql client and no docker: we can't verify OR create. Don't guess "needs bootstrap" (which would
    # die with a misleading superuser error for an already-provisioned managed DB) — let apply_migrations
    # surface the real prerequisite ("install libpq / run via docker").
    warn "cannot verify the database (no psql client, no docker db) — attempting migrations directly"
  fi
  apply_migrations                   # idempotent platform/deploy/migrate.sql
}

# --- seeding ---
seed_admin() {
  need node || die "node is required to seed (install Node >= 22.12)"
  say "Seeding first org + admin (idempotent; password printed once on creation)"
  DATABASE_URL="$(database_url)" node "$SEED_ADMIN_SCRIPT"
}
# The demo tenant writes tamper-evident chained rows, so it needs the API BUILT (dist/common/chain.js)
# and the SAME chain key the API uses (CAGIS_CHAIN_KEY, falling back to SESSION_SECRET) — both read from
# the API .env. DEMO_RESEED=1 / DEMO_ADMIN_PASSWORD are honored via the inherited environment.
seed_demo() {
  need node || die "node is required to seed (install Node >= 22.12)"
  [ -f "$API_DIR/dist/common/chain.js" ] || die "demo seed needs the API built (missing $API_DIR/dist/common/chain.js). Run: npm --workspace @cagis/api run build  (or ./setup.sh), then retry."
  local ck ss; ck="$(env_val "$API_ENV" CAGIS_CHAIN_KEY)"; ss="$(env_val "$API_ENV" SESSION_SECRET)"
  say "Seeding demo tenant 'Demo Corp' (idempotent by slug; DEMO_RESEED=1 to rebuild)"
  DEMO_SEED=1 DATABASE_URL="$(database_url)" CAGIS_CHAIN_KEY="$ck" SESSION_SECRET="$ss" node "$SEED_DEMO_SCRIPT"
}

# --- optional gateways (nohup + pidfile in .run/, same pattern as api/web) ---
# start_gateway <name> <dir> <port>. Env from the API .env: gateways present CAGIS_GATEWAY_SECRET to the
# API and reach it on loopback. A TCP-listen probe is the readiness check (no universal /healthz route).
start_gateway() {
  local name="$1" dir="$2" port="$3" pf="$RUN_DIR/$name.pid" pid gw_secret
  pid="$(cat "$pf" 2>/dev/null || true)"
  if pid_alive "$pid"; then ok "$name already running (pid $pid) on :$port"; return; fi
  if tcp_open 127.0.0.1 "$port"; then ok "Port :$port already in use — leaving the existing $name"; return; fi
  gw_secret="$(env_val "$API_ENV" CAGIS_GATEWAY_SECRET)"
  say "Starting $name on :$port"
  ( cd "$dir" && PORT="$port" CAGIS_API_BASE="http://127.0.0.1:$API_PORT" CAGIS_GATEWAY_SECRET="$gw_secret" \
      nohup node server.mjs >"$RUN_DIR/$name.log" 2>&1 & echo $! >"$pf" )
  local i; for i in $(seq 1 20); do tcp_open 127.0.0.1 "$port" && { ok "$name up on :$port"; return; }; sleep 0.5; done
  warn "$name not listening on :$port yet — check $RUN_DIR/$name.log"
}
start_gateways() {
  start_gateway mcp-gateway "$MCP_GW_DIR" "$MCP_PORT"
  start_gateway llm-gateway "$LLM_GW_DIR" "$LLM_PORT"
}
