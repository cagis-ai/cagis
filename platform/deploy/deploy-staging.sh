#!/usr/bin/env bash
# CAGIS — staging deploy (repeatable). Run ON THE SERVER as root (or with sudo).
#
#   sudo /srv/CAGIS/platform/deploy/deploy-staging.sh
#
# This ships UPDATES: pull → unit tests (gate) → migrate DB → install (npm ci) → build api+web
# → chown → restart (api + web + gateways) → health. Aborts BEFORE touching the DB or services
# if the security-critical unit tests fail.
# FIRST-TIME server setup (Postgres restore, systemd units, nginx + TLS, and channel credentials)
# is in platform/DEPLOY.md. The canonical nginx config — including the per-location proxy_read_timeout
# fix (llm 3600s streaming, api 300s for audit verify, mcp 600s headroom) — is committed at
# platform/deploy/nginx/cagis.conf; copy it to /etc/nginx and `nginx -t && systemctl reload nginx`.
# The gateway units are documented in platform/services/{mcp,llm}-gateway/README.md.
# (their restart/health here are soft — skipped until each unit is installed; this script also
# probes the PUBLIC nginx route for each so a missing location block shows up in the summary).
#
# Channel delivery + secrets are configured in apps/api/.env and the dashboard — NOT here.
# Required env in apps/api/.env: DATABASE_URL, SESSION_SECRET (prod fail-fast if weak),
# CAGIS_GATEWAY_SECRET (must match the gateway units, else LLM routing fails closed), API_PORT, and the
# ENABLE_*_DELIVERY / TWILIO_PUBLIC_BASE / TEAMS_VALIDATE_JWT flags (see apps/api/.env.example).
# (HOOKS_DIR is optional — the /download endpoint defaults to the repo's plugin/hooks/.)
set -euo pipefail

REPO="${REPO:-/srv/CAGIS}"
PLATFORM="$REPO/platform"
SERVICE_USER="${SERVICE_USER:-cagis}"
API_BASE="${NEXT_PUBLIC_API_URL:-https://test-hrms.setupinsaudi.com/cagis/api}"
BASE_PATH_VAL="${BASE_PATH:-/cagis}"
API_PORT="${API_PORT:-8091}"
GATEWAY_PORT="${CAGIS_GATEWAY_PORT:-8092}"

say() { printf '\n==> %s\n' "$*"; }

say "Pull latest code"
git config --global --add safe.directory "$REPO" >/dev/null 2>&1 || true
git -C "$REPO" pull --ff-only

say "Unit tests (gate — abort before any mutation if these fail)"
# Pure node:test over the security-critical logic: the gateways' SSRF / token-sealing / OAuth-
# redirect guards, the approval-hook risk classifier + detokenize-only-on-allow invariant, and
# the DLP engine (metadata-only). No DB, no build, no deps — safe to run before migrate/restart.
# A failure here stops the deploy (set -e) so a broken commit never reaches the running system.
node --test \
  "$PLATFORM/services/llm-gateway/server.test.mjs" \
  "$PLATFORM/services/llm-gateway/pricing.test.mjs" \
  "$PLATFORM/services/llm-gateway/usage-extract.test.mjs" \
  "$PLATFORM/services/llm-gateway/controls.test.mjs" \
  "$PLATFORM/services/mcp-gateway/server.test.mjs" \
  "$REPO/plugin/hooks/claude-approval-hook-v2.test.mjs" \
  "$REPO/plugin/hooks/detectors.test.mjs" \
  "$REPO/plugin/hooks/threats.test.mjs"

say "DB migrations (idempotent)"
DBURL="$(grep -E '^DATABASE_URL=' "$PLATFORM/apps/api/.env" | head -1 | cut -d= -f2- | tr -d '"')"
[ -n "$DBURL" ] || { echo "ERROR: DATABASE_URL not found in apps/api/.env"; exit 1; }
psql "$DBURL" -v ON_ERROR_STOP=1 -f "$PLATFORM/deploy/migrate.sql"

say "Install deps + build (API tsc, web with basePath=$BASE_PATH_VAL)"
cd "$PLATFORM"
# Reproducible install from the committed lockfile (avoids the dependency-drift class of bugs).
# Falls back to `npm install` if the lockfile is out of sync, with a warning to reconcile it.
npm ci --no-audit --no-fund || { echo "WARN: 'npm ci' failed (lockfile drift?) — falling back to 'npm install'. Reconcile platform/package-lock.json."; npm install --no-audit --no-fund; }
npm --workspace @cagis/api run build
npm --workspace @cagis/api run test:api   # controller unit tests (needs dist/; aborts deploy on failure)
BASE_PATH="$BASE_PATH_VAL" NEXT_PUBLIC_API_URL="$API_BASE" npm --workspace @cagis/web run build

say "Restore service-user ownership ($SERVICE_USER)"
chown -R "$SERVICE_USER:$SERVICE_USER" "$REPO"

say "Restart services"
systemctl restart cagis-api cagis-web
# Add-on gateways — soft: only restart the ones whose unit is installed.
for unit in cagis-mcp-gateway cagis-llm-gateway; do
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
  journalctl -u cagis-api -n 40 --no-pager || true
  exit 1
fi

# Add-on gateway health — soft (never fails the deploy). port → status.
gw_health() {  # $1=unit $2=port → echoes status
  if ! systemctl cat "$1" >/dev/null 2>&1; then echo "not installed"; return; fi
  for i in $(seq 1 15); do if curl -fsS "http://127.0.0.1:$2/healthz" >/dev/null 2>&1; then echo "ok on :$2"; return; fi; sleep 1; done
  echo "UNHEALTHY"; journalctl -u "$1" -n 20 --no-pager || true
}
MCP_STATUS="$(gw_health cagis-mcp-gateway "${GATEWAY_PORT}")"
LLM_STATUS="$(gw_health cagis-llm-gateway "${LLM_GATEWAY_PORT:-8093}")"

# Public route THROUGH nginx — surfaces a missing/misconfigured /cagis/{mcp,llm} location so
# `export ANTHROPIC_BASE_URL=.../cagis/llm` actually resolves. Soft (never fails the deploy).
pub_health() {  # $1=unit $2=public-healthz-url → status
  systemctl cat "$1" >/dev/null 2>&1 || { echo "n/a (unit not installed)"; return; }
  if curl -fsS -o /dev/null "$2" 2>/dev/null; then echo "reachable"; else echo "NOT REACHABLE — add the nginx location + 'nginx -t && systemctl reload nginx' (see the unit's README)"; fi
}
MCP_PUB="$(pub_health cagis-mcp-gateway "${API_BASE%/api}/mcp/healthz")"
LLM_PUB="$(pub_health cagis-llm-gateway "${API_BASE%/api}/llm/healthz")"

printf '\nDeploy complete.\n  API         : %s/healthz\n  Web         : %s\n  MCP gateway : %s   | public %s/mcp : %s\n  LLM gateway : %s   | public %s/llm : %s\n' \
  "$API_BASE" "${API_BASE%/api}" \
  "$MCP_STATUS" "${API_BASE%/api}" "$MCP_PUB" \
  "$LLM_STATUS" "${API_BASE%/api}" "$LLM_PUB"
