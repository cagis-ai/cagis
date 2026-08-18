#!/usr/bin/env bash
# CAGIS.ai — start the local stack.
#
#   ./start.sh                start in dev mode (Next dev server, HMR)
#   ./start.sh --prod         production-style (next build + next start)
#   ./start.sh --no-build     skip the API/web build step (use existing dist/.next)
#   MODE=prod ./start.sh      same as --prod
#
# ALWAYS, on every start: ensures Postgres is up and RE-APPLIES the idempotent DB migrations
# (platform/deploy/migrate.sql) before booting the API — so a schema change is never missed.
# Runs the API and web in the background; logs + pidfiles live in .run/.

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/scripts/stack-lib.sh"

MODE="${MODE:-dev}"
BUILD=1
for arg in "$@"; do
  case "$arg" in
    --prod) MODE=prod ;;
    --dev)  MODE=dev ;;
    --no-build) BUILD=0 ;;
    -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done

[ -f "$API_ENV" ] || die "No $API_ENV — run ./setup.sh first."
mkdir -p "$RUN_DIR"

say "CAGIS.ai stack — starting (mode: $MODE)"

# 1) database + migrations (always) -----------------------------------------
ensure_db
apply_migrations

# 2) API ---------------------------------------------------------------------
API_PID="$(cat "$RUN_DIR/api.pid" 2>/dev/null || true)"
if pid_alive "$API_PID"; then
  ok "API already running (pid $API_PID) on :$API_PORT"
elif tcp_open 127.0.0.1 "$API_PORT"; then
  ok "Port :$API_PORT already in use — leaving the existing API (not started by this script)"
else
  if [ "$BUILD" = 1 ]; then
    say "Building API (tsc)"
    ( cd "$PLATFORM" && npm --workspace @cagis/api run build ) >"$RUN_DIR/api-build.log" 2>&1 \
      || { tail -n 30 "$RUN_DIR/api-build.log" >&2; die "API build failed (see $RUN_DIR/api-build.log)"; }
  fi
  [ -f "$API_DIR/dist/main.js" ] || die "API not built ($API_DIR/dist/main.js missing). Run without --no-build."
  say "Starting API on :$API_PORT"
  ( cd "$API_DIR" && nohup node --env-file=.env dist/main.js >"$RUN_DIR/api.log" 2>&1 & echo $! >"$RUN_DIR/api.pid" )
  if wait_http "http://127.0.0.1:$API_PORT/healthz" 45; then ok "API healthy — http://127.0.0.1:$API_PORT/healthz"
  else warn "API health check timed out — check $RUN_DIR/api.log"; fi
fi

# 3) web ---------------------------------------------------------------------
WEB_PID="$(cat "$RUN_DIR/web.pid" 2>/dev/null || true)"
if pid_alive "$WEB_PID"; then
  ok "Web already running (pid $WEB_PID) on :$WEB_PORT"
elif tcp_open 127.0.0.1 "$WEB_PORT"; then
  ok "Port :$WEB_PORT already in use — leaving the existing web server (not started by this script)"
else
  if [ "$MODE" = prod ]; then
    if [ "$BUILD" = 1 ]; then
      say "Building web (next build)"
      ( cd "$WEB_DIR" && npx --no-install next build ) >"$RUN_DIR/web-build.log" 2>&1 \
        || { tail -n 30 "$RUN_DIR/web-build.log" >&2; die "web build failed (see $RUN_DIR/web-build.log)"; }
    fi
    say "Starting web (next start) on :$WEB_PORT"
    ( cd "$WEB_DIR" && nohup npx --no-install next start -p "$WEB_PORT" >"$RUN_DIR/web.log" 2>&1 & echo $! >"$RUN_DIR/web.pid" )
  else
    say "Starting web (next dev) on :$WEB_PORT"
    ( cd "$WEB_DIR" && nohup npx --no-install next dev -p "$WEB_PORT" >"$RUN_DIR/web.log" 2>&1 & echo $! >"$RUN_DIR/web.pid" )
  fi
  if wait_http "http://127.0.0.1:$WEB_PORT" 60; then ok "Web up — http://localhost:$WEB_PORT"
  else warn "Web not responding yet — check $RUN_DIR/web.log (Next can take a few seconds to compile)"; fi
fi

printf '\n%s✓ stack running%s\n' "$c_g" "$c_0"
printf '  Web   http://localhost:%s\n  API   http://127.0.0.1:%s/healthz\n  Logs  %s/{api,web}.log\n  Stop  ./stop.sh\n' \
  "$WEB_PORT" "$API_PORT" "$RUN_DIR"
