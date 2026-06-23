#!/usr/bin/env bash
# Reins — staging deploy (repeatable). Run ON THE SERVER as root (or with sudo).
#
#   sudo /srv/AIReins/platform/deploy/deploy-staging.sh
#
# This ships UPDATES: pull → migrate DB → install → build api+web → chown → restart
# (api + web + mcp-gateway) → health.
# FIRST-TIME server setup (Postgres restore, systemd units, nginx + TLS, the nginx
# `proxy_read_timeout 600s` long-poll fix, and channel credentials) is in platform/DEPLOY.md.
# The MCP gateway unit + its nginx `/aireins/mcp` location: platform/services/mcp-gateway/README.md
# (its restart/health here are soft — skipped until that unit is installed).
#
# Channel delivery + secrets are configured in apps/api/.env and the dashboard — NOT here.
# Required env in apps/api/.env: DATABASE_URL, SESSION_SECRET, HOOKS_DIR, API_PORT, and the
# ENABLE_*_DELIVERY / TWILIO_PUBLIC_BASE / TEAMS_VALIDATE_JWT flags (see apps/api/.env.example).
set -euo pipefail

REPO="${REPO:-/srv/AIReins}"
PLATFORM="$REPO/platform"
SERVICE_USER="${SERVICE_USER:-aireins}"
API_BASE="${NEXT_PUBLIC_API_URL:-https://test-hrms.setupinsaudi.com/aireins/api}"
BASE_PATH_VAL="${BASE_PATH:-/aireins}"
API_PORT="${API_PORT:-8091}"
GATEWAY_PORT="${AIREINS_GATEWAY_PORT:-8092}"

say() { printf '\n==> %s\n' "$*"; }

say "Pull latest code"
git config --global --add safe.directory "$REPO" >/dev/null 2>&1 || true
git -C "$REPO" pull --ff-only

say "DB migrations (idempotent)"
DBURL="$(grep -E '^DATABASE_URL=' "$PLATFORM/apps/api/.env" | head -1 | cut -d= -f2- | tr -d '"')"
[ -n "$DBURL" ] || { echo "ERROR: DATABASE_URL not found in apps/api/.env"; exit 1; }
psql "$DBURL" -v ON_ERROR_STOP=1 -f "$PLATFORM/deploy/migrate.sql"

say "Install deps + build (API tsc, web with basePath=$BASE_PATH_VAL)"
cd "$PLATFORM"
npm install --no-audit --no-fund
npm --workspace @aireins/api run build
BASE_PATH="$BASE_PATH_VAL" NEXT_PUBLIC_API_URL="$API_BASE" npm --workspace @aireins/web run build

say "Restore service-user ownership ($SERVICE_USER)"
chown -R "$SERVICE_USER:$SERVICE_USER" "$REPO"

say "Restart services"
systemctl restart aireins-api aireins-web
# MCP gateway (claude.ai/Cowork connector) — soft: only if its unit is installed.
if systemctl cat aireins-mcp-gateway >/dev/null 2>&1; then
  systemctl restart aireins-mcp-gateway
else
  echo "(aireins-mcp-gateway unit not installed yet — see platform/services/mcp-gateway/README.md; skipping)"
fi

say "Health check"
ok=0
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${API_PORT}/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done
if [ "$ok" != 1 ]; then
  echo "ERROR: API did not become healthy"
  journalctl -u aireins-api -n 40 --no-pager || true
  exit 1
fi

# Gateway health — soft (never fails the deploy; it's an optional add-on service).
GW_STATUS="not installed"
if systemctl cat aireins-mcp-gateway >/dev/null 2>&1; then
  gok=0
  for i in $(seq 1 15); do
    if curl -fsS "http://127.0.0.1:${GATEWAY_PORT}/healthz" >/dev/null 2>&1; then gok=1; break; fi
    sleep 1
  done
  if [ "$gok" = 1 ]; then GW_STATUS="ok on :${GATEWAY_PORT}"; else GW_STATUS="UNHEALTHY"; echo "WARN: aireins-mcp-gateway not healthy"; journalctl -u aireins-mcp-gateway -n 20 --no-pager || true; fi
fi

printf '\nDeploy complete.\n  API     : %s/healthz\n  Web     : %s\n  Gateway : %s  (%s/mcp)\n' "$API_BASE" "${API_BASE%/api}" "$GW_STATUS" "${API_BASE%/api}"
