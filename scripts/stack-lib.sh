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
    psql "$u" -v ON_ERROR_STOP=1 -q -f "$MIGRATE_SQL"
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
