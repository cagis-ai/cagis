#!/usr/bin/env bash
# CAGIS.ai — initialize the database (idempotent; safe to re-run).
#
#   ./db-init.sh
#
# What it does:
#   1. ensures Postgres is reachable (an already-running native/external Postgres is used as-is; otherwise
#      the docker-compose `db` service is started)
#   2. if the role + database named in DATABASE_URL don't exist yet, CREATES them — this needs a Postgres
#      SUPERUSER connection: on the DB host `sudo -u postgres psql` is used automatically; otherwise pass
#      PSQL_SUPERUSER_URL=postgres://postgres:…@host:port/postgres
#   3. applies the idempotent schema migrations (platform/deploy/migrate.sql)
#
# Run this once on a fresh server (after ./provision.sh installed Postgres and ./setup.sh wrote the .env),
# or any time you want to (re-)apply migrations. ./setup.sh and ./start.sh call the same logic.

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/scripts/stack-lib.sh"

for arg in "$@"; do
  case "$arg" in
    -h|--help) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done

[ -f "$API_ENV" ] || die "No $API_ENV — run ./setup.sh first (it writes the API .env with DATABASE_URL)."

say "CAGIS.ai — database init"
db_init
printf '\n%s✓ database ready%s\n' "$c_g" "$c_0"
printf '  Next:  %s./seed.sh%s   (create the first admin)   then   %s./start.sh%s\n' "$c_b" "$c_0" "$c_b" "$c_0"
