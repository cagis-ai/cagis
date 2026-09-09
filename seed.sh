#!/usr/bin/env bash
# CAGIS.ai — seed data (idempotent; safe to re-run).
#
#   ./seed.sh                seed a first org + admin so you can log in (password printed once on creation)
#   ./seed.sh --demo         ALSO seed the fully-populated "Demo Corp" demo tenant (every dashboard gets
#                            realistic data) — needs the API built (dist/); tamper-evident rows verify
#   ./seed.sh --demo-only    only the demo tenant (skip the admin)
#
# Admin overrides:  SEED_ORG, SEED_USERNAME, SEED_EMAIL, SEED_PASSWORD
# Demo overrides:   DEMO_RESEED=1 (wipe+rebuild the demo org), DEMO_ADMIN_PASSWORD=… (set/reset its login)
#
# The DB must be initialized first (./db-init.sh or ./setup.sh). DATABASE_URL + CAGIS_CHAIN_KEY are read
# from platform/apps/api/.env.

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/scripts/stack-lib.sh"

ADMIN=1; DEMO=0
for arg in "$@"; do
  case "$arg" in
    --demo) DEMO=1 ;;
    --demo-only) DEMO=1; ADMIN=0 ;;
    -h|--help) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done

[ -f "$API_ENV" ] || die "No $API_ENV — run ./setup.sh first."

say "CAGIS.ai — seed"
[ "$ADMIN" = 1 ] && seed_admin
[ "$DEMO" = 1 ]  && seed_demo
printf '\n%s✓ seed complete%s\n' "$c_g" "$c_0"
