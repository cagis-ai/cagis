#!/usr/bin/env bash
# CAGIS.ai — stop the local stack.
#
#   ./stop.sh            stop the API, web, and gateways (leaves Postgres running so data persists)
#   ./stop.sh --db       also stop the docker Postgres (container stops; the named volume is kept)
#   ./stop.sh --all      alias for --db
#
# Stops by pidfile (.run/*.pid); falls back to whatever is listening on the port.

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/scripts/stack-lib.sh"

STOP_DB=0
for arg in "$@"; do
  case "$arg" in
    --db|--all) STOP_DB=1 ;;
    -h|--help) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done

# stop a named process: graceful TERM (+ children), then KILL; fall back to the port listener.
stop_proc() { # name port
  local name="$1" port="$2" pf="$RUN_DIR/$1.pid" pid
  pid="$(cat "$pf" 2>/dev/null || true)"
  if pid_alive "$pid"; then
    say "Stopping $name (pid $pid)"
    # kill the process group so Next's child server goes down too
    kill -TERM "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    local i; for i in $(seq 1 20); do pid_alive "$pid" || break; sleep 0.25; done
    pid_alive "$pid" && { kill -9 "$pid" 2>/dev/null || true; }
    ok "$name stopped"
  elif need lsof && [ -n "$(lsof -ti tcp:"$port" 2>/dev/null || true)" ]; then
    say "Stopping $name by port :$port"
    lsof -ti tcp:"$port" 2>/dev/null | xargs kill 2>/dev/null || true
    ok "$name stopped"
  else
    ok "$name not running"
  fi
  rm -f "$pf"
}

say "CAGIS.ai stack — stopping"
# Gateways first (reverse of start order); no-ops if they were never started.
stop_proc llm-gateway "$LLM_PORT"
stop_proc mcp-gateway "$MCP_PORT"
stop_proc web "$WEB_PORT"
stop_proc api "$API_PORT"

if [ "$STOP_DB" = 1 ]; then
  if need docker && [ -f "$COMPOSE" ]; then
    say "Stopping Postgres (docker compose stop — volume kept)"
    ( cd "$ROOT" && docker compose stop db ) && ok "Postgres stopped"
  else
    warn "Skipping DB stop (docker/compose not available)"
  fi
else
  ok "Postgres left running (use ./stop.sh --db to stop it too)"
fi

printf '\n%s✓ stopped%s\n' "$c_g" "$c_0"
