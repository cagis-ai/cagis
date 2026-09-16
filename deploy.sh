#!/usr/bin/env bash
# CAGIS.ai — deploy the latest code to THIS server (shell / systemd, single host). Repeatable UPDATE:
# git pull → apply idempotent migrations → build api + web → re-own to the service user → restart the
# installed systemd services → health-check. Run on the server as root. (First-time setup is
# provision.sh → setup.sh → setup-nginx.sh; see platform/DEPLOY.md.) NOT for the sub-path staging layout —
# this builds the web at the ROOT with the NEXT_PUBLIC_API_URL already in apps/web/.env.local.
#
#   ./deploy.sh                pull + migrate + build api & web + restart + verify
#   ./deploy.sh --no-pull      deploy the current working tree (skip git pull)
#   ./deploy.sh --api-only     build + restart only the API (skip the heavy web build)
#   ./deploy.sh --web-only     build + restart only the web
#   ./deploy.sh --deps         force `npm ci` (deps are auto-installed when package-lock.json changes)
#   ./deploy.sh --dry-run      print what it would do, change nothing

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/scripts/stack-lib.sh"   # say/ok/warn/die/need + ROOT/PLATFORM/API_DIR/WEB_DIR + ensure_db/apply_migrations + ports

PULL=1; BUILD_API=1; BUILD_WEB=1; DEPS=0; DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --no-pull) PULL=0 ;;
    --api-only) BUILD_WEB=0 ;;
    --web-only) BUILD_API=0 ;;
    --deps) DEPS=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done
[ "$DRY_RUN" = 1 ] || [ "$(id -u)" -eq 0 ] || { need sudo || die "run as root (systemctl + chown need it). Preview with --dry-run."; }
SUDO=""; [ "$DRY_RUN" = 0 ] && [ "$(id -u)" -ne 0 ] && SUDO="sudo"
SERVICE_USER="${CAGIS_SERVICE_USER:-cagis}"
run() { if [ "$DRY_RUN" = 1 ]; then printf '  %s$ %s%s\n' "$c_d" "$*" "$c_0"; else eval "$@"; fi; }

[ -f "$API_ENV" ] || die "no $API_ENV — run ./setup.sh first (this deploys an already-installed server)."
say "CAGIS deploy  ·  $ROOT$([ "$DRY_RUN" = 1 ] && echo '  ·  DRY-RUN')"

# 1) pull -----------------------------------------------------------------------------------------------
if [ "$PULL" = 1 ]; then
  say "Pulling latest code"
  run "git -C '$ROOT' config --global --add safe.directory '$ROOT' >/dev/null 2>&1 || true"
  run "git -C '$ROOT' pull --ff-only"
fi

# 1b) stamp build provenance so `healthz.commit` reflects THIS deploy -----------------------------------
# The k8s/Docker path bakes GIT_SHA into the image via the Dockerfile; the shell/systemd path has no image
# build, so without this healthz.commit is ALWAYS "dev" and a deploy is unverifiable ("is my change even
# live?"). Write the deployed short SHA + build time into the API .env — systemd loads it as EnvironmentFile,
# so the API reports it on the next restart (step 4). Idempotent upsert: only the GIT_SHA/BUILD_TIME lines are
# rewritten (via a temp file `cat` back into place, preserving the .env's 600 perms + inode), never the
# generated secrets. `git describe`-style short SHA matches what CI pins, so both deploy modes read alike.
STAMP_SHA="$(git -C "$ROOT" rev-parse --short=12 HEAD 2>/dev/null || echo dev)"
STAMP_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
say "Stamping build provenance (GIT_SHA=$STAMP_SHA)"
if [ "$DRY_RUN" = 1 ]; then
  printf '  %s$ upsert GIT_SHA=%s BUILD_TIME=%s → %s%s\n' "$c_d" "$STAMP_SHA" "$STAMP_TIME" "$API_ENV" "$c_0"
else
  _stamp_tmp="$(mktemp)"
  grep -vE '^(GIT_SHA|BUILD_TIME)=' "$API_ENV" > "$_stamp_tmp" 2>/dev/null || true
  printf 'GIT_SHA=%s\nBUILD_TIME=%s\n' "$STAMP_SHA" "$STAMP_TIME" >> "$_stamp_tmp"
  cat "$_stamp_tmp" > "$API_ENV"; rm -f "$_stamp_tmp"
fi

# 1c) Signed self-update: publish the COMMITTED release artifacts into CAGIS_UPDATE_DIR so a plain
# `git pull && ./deploy.sh` distributes plugin updates — no manual copy. release/update/{manifest,bundle}.json
# are PUBLIC signed bytes (the ed25519 private signing key never touches git or the server). Absent ⇒ nothing
# to publish; the endpoints simply offer no update (never breaks a deploy).
UPD_DIR="$(grep -aE '^[[:space:]]*CAGIS_UPDATE_DIR=' "$API_ENV" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '[:space:]')"
if [ -n "$UPD_DIR" ]; then
  run "$SUDO mkdir -p '$UPD_DIR'"
  if [ -f "$ROOT/release/update/manifest.json" ] && [ -f "$ROOT/release/update/bundle.json" ]; then
    run "$SUDO cp -f '$ROOT/release/update/manifest.json' '$ROOT/release/update/bundle.json' '$UPD_DIR/'"
    run "$SUDO chown -R '$SERVICE_USER' '$UPD_DIR' 2>/dev/null || true"
    say "published signed self-update → $UPD_DIR"
  else
    say "CAGIS_UPDATE_DIR ready ($UPD_DIR) — no committed release/update artifacts yet, so no update is offered"
  fi
fi

# 2) deps (auto on lockfile change, or forced with --deps) + migrate -----------------------------------
# A dependency change ships in platform/package-lock.json — e.g. #75's TypeScript 5→6 bump, which the
# TS6-only tsconfig ("ignoreDeprecations": "6.0") REQUIRES: a stale TS 5 fails the build with TS5103. A
# routine deploy can't know a PR touched deps, so DETECT it: compare the lockfile's hash to the one
# recorded at the last successful install (in .run/, gitignored). Mismatch — or no record yet — → npm ci.
# This also guards the pinned Nest 11 major: a node_modules left stale after a lockfile change breaks boot.
DEPS_STAMP="$RUN_DIR/.deps-lock.sha"
lock_hash() { { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1" 2>/dev/null; } | awk '{print $1}'; }
if [ "$DEPS" = 0 ] && [ -f "$PLATFORM/package-lock.json" ] \
   && [ "$(lock_hash "$PLATFORM/package-lock.json")" != "$(cat "$DEPS_STAMP" 2>/dev/null || true)" ]; then
  DEPS=1; say "package-lock.json changed since the last deploy → installing dependencies"
fi
if [ "$DEPS" = 1 ]; then
  say "Installing dependencies (npm ci)"
  run "( cd '$PLATFORM' && npm ci --no-audit --no-fund )" || die "npm ci failed (out of memory? add swap — see DEPLOY.md)"
  # Record the installed lockfile hash so the next deploy only reinstalls when deps actually change.
  if [ "$DRY_RUN" = 0 ]; then mkdir -p "$RUN_DIR"; lock_hash "$PLATFORM/package-lock.json" > "$DEPS_STAMP" 2>/dev/null || true; fi
fi
say "Applying DB migrations (idempotent)"
if [ "$DRY_RUN" = 1 ]; then printf '  %s$ psql \"\$DATABASE_URL\" -f %s%s\n' "$c_d" "$MIGRATE_SQL" "$c_0"; else ensure_db; apply_migrations; fi

# 3) build ----------------------------------------------------------------------------------------------
# The web bakes NEXT_PUBLIC_API_URL from apps/web/.env.local (set by setup-nginx.sh) — no override here.
if [ "$BUILD_API" = 1 ]; then
  say "Building API (tsc)"
  run "( cd '$PLATFORM' && npm run build --workspace @cagis/api )" || die "API build failed"
fi
if [ "$BUILD_WEB" = 1 ]; then
  say "Building web (next build — needs ~1-2 GB RAM; add swap on a small box)"
  run "( cd '$PLATFORM' && npm run build --workspace @cagis/web )" || die "web build failed (out of memory? add swap — see DEPLOY.md)"
fi

# 4) re-own + restart -----------------------------------------------------------------------------------
# Built as root → the unprivileged service user must be able to read dist/.next/node_modules.
say "Re-owning the tree to '$SERVICE_USER' + restarting services"
run "$SUDO chown -R '$SERVICE_USER':'$SERVICE_USER' '$ROOT'"
UNITS=""
for u in cagis-api cagis-web cagis-mcp-gateway cagis-llm-gateway; do
  # only the built services + installed units. Skip the api/web unit that a --*-only run didn't rebuild.
  [ "$u" = cagis-api ] && [ "$BUILD_API" = 0 ] && continue
  [ "$u" = cagis-web ] && [ "$BUILD_WEB" = 0 ] && continue
  if [ "$DRY_RUN" = 1 ] || systemctl cat "$u" >/dev/null 2>&1; then UNITS="$UNITS $u"; fi
done
[ -n "$UNITS" ] && run "$SUDO systemctl restart$UNITS"
ok "restarted:$UNITS"

# 5) verify ---------------------------------------------------------------------------------------------
if [ "$DRY_RUN" = 0 ] && [ "$BUILD_API" = 1 ]; then
  say "Health check"
  if wait_http "http://127.0.0.1:$API_PORT/healthz" 30; then
    ok "API healthy on :$API_PORT"
    # Confirm the running build reports the SHA we just stamped — this is the deploy actually taking effect.
    live_sha="$(curl -fsS "http://127.0.0.1:$API_PORT/healthz" 2>/dev/null | sed -n 's/.*"commit":"\([^"]*\)".*/\1/p')"
    if [ "$live_sha" = "$STAMP_SHA" ]; then ok "healthz.commit=$live_sha (matches deployed HEAD)"
    else warn "healthz.commit=${live_sha:-?} but deployed HEAD=$STAMP_SHA — the API may not have restarted onto the new build (check: journalctl -u cagis-api -n 40 --no-pager)"; fi
  else warn "API not healthy yet — check: journalctl -u cagis-api -n 40 --no-pager"; fi
fi

printf '\n%s✓ deploy complete%s\n' "$c_g" "$c_0"
WEB_PUBLIC="$(env_val "$WEB_ENV" NEXT_PUBLIC_API_URL | sed 's#/api/*$##')"
printf '  Verify:  %scurl -s %s/api/healthz%s   ·   dashboard %s%s%s\n' "$c_b" "${WEB_PUBLIC:-http://127.0.0.1:$API_PORT}" "$c_0" "$c_b" "${WEB_PUBLIC:-}" "$c_0"
