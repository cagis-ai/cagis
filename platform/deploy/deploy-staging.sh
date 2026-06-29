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
# Required env in apps/api/.env: DATABASE_URL, SESSION_SECRET (prod fail-fast if weak),
# AIREINS_GATEWAY_SECRET (must match the gateway units, else LLM routing fails closed), HOOKS_DIR, API_PORT, and the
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
# Add-on gateways — soft: only restart the ones whose unit is installed.
for unit in aireins-mcp-gateway aireins-llm-gateway; do
  if systemctl cat "$unit" >/dev/null 2>&1; then systemctl restart "$unit"; else echo "($unit not installed yet — see platform/services/*/README.md; skipping)"; fi
done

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

# Add-on gateway health — soft (never fails the deploy). port → status.
gw_health() {  # $1=unit $2=port → echoes status
  if ! systemctl cat "$1" >/dev/null 2>&1; then echo "not installed"; return; fi
  for i in $(seq 1 15); do if curl -fsS "http://127.0.0.1:$2/healthz" >/dev/null 2>&1; then echo "ok on :$2"; return; fi; sleep 1; done
  echo "UNHEALTHY"; journalctl -u "$1" -n 20 --no-pager || true
}
MCP_STATUS="$(gw_health aireins-mcp-gateway "${GATEWAY_PORT}")"
LLM_STATUS="$(gw_health aireins-llm-gateway "${LLM_GATEWAY_PORT:-8093}")"

printf '\nDeploy complete.\n  API         : %s/healthz\n  Web         : %s\n  MCP gateway : %s  (%s/mcp)\n  LLM gateway : %s  (%s/llm)\n' "$API_BASE" "${API_BASE%/api}" "$MCP_STATUS" "${API_BASE%/api}" "$LLM_STATUS" "${API_BASE%/api}"
