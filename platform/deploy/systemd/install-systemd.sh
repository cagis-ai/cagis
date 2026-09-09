#!/usr/bin/env bash
# CAGIS.ai — install + enable the systemd units so the stack runs as a service (survives reboot/crash).
# Renders the templates in this directory with THIS server's real values (repo path, node/npm binaries,
# service user), installs them to /etc/systemd/system, and `enable --now`s them. Idempotent. Needs root.
#
#   sudo platform/deploy/systemd/install-systemd.sh                install + enable cagis-api, cagis-web
#   sudo platform/deploy/systemd/install-systemd.sh --gateways     ALSO install the MCP + LLM gateway units
#   sudo CAGIS_SERVICE_USER=cagis platform/deploy/systemd/install-systemd.sh
#   platform/deploy/systemd/install-systemd.sh --dry-run           print what WOULD happen, change nothing
#
# Prereqs: ./provision.sh (Node + service user), ./setup.sh (writes .env, builds api+web). The web unit
# runs `next start`, so the web must be BUILT first (setup.sh / start.sh --prod do this).

set -euo pipefail
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$HERE/../../.." && pwd)"   # repo root (the dir containing platform/)

if [ -t 1 ]; then c_b=$'\033[34m'; c_g=$'\033[32m'; c_r=$'\033[31m'; c_y=$'\033[33m'; c_d=$'\033[2m'; c_0=$'\033[0m'
else c_b=''; c_g=''; c_r=''; c_y=''; c_d=''; c_0=''; fi
say()  { printf '%s==>%s %s\n' "$c_b" "$c_0" "$*"; }
ok()   { printf '  %s✓%s %s\n'  "$c_g" "$c_0" "$*"; }
warn() { printf '  %s!%s %s\n'  "$c_y" "$c_0" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$c_r" "$c_0" "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

GATEWAYS=0; DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --gateways) GATEWAYS=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done
run() { if [ "$DRY_RUN" = 1 ]; then printf '  %s$ %s%s\n' "$c_d" "$*" "$c_0"; else eval "$@"; fi; }

# --dry-run can be previewed on any machine; a real install needs Linux systemd + root.
if [ "$DRY_RUN" = 0 ]; then
  have systemctl || die "no systemd here. This installer targets a Linux server. On macOS use the launchd
  plists in platform/deploy/ (com.cagis.*.plist), or just run ./start.sh --prod. (Preview with --dry-run.)"
  [ "$(id -u)" -eq 0 ] || die "run as root: sudo platform/deploy/systemd/install-systemd.sh"
fi

NODE_BIN="$(command -v node || true)"; [ -n "$NODE_BIN" ] || { [ "$DRY_RUN" = 1 ] && NODE_BIN=/usr/bin/node || die "node not found on PATH — run  sudo ./provision.sh  first."; }
NPM_BIN="$(command -v npm || true)";  [ -n "$NPM_BIN" ]  || { [ "$DRY_RUN" = 1 ] && NPM_BIN=/usr/bin/npm   || die "npm not found on PATH — run  sudo ./provision.sh  first."; }
SERVICE_USER="${CAGIS_SERVICE_USER:-cagis}"

DRYLABEL=""; [ "$DRY_RUN" = 1 ] && DRYLABEL=" · DRY-RUN"
say "CAGIS systemd install  (root: $ROOT · user: $SERVICE_USER · node: $NODE_BIN$DRYLABEL)"
[ -f "$ROOT/platform/apps/api/.env" ] || die "missing $ROOT/platform/apps/api/.env — run ./setup.sh first."
[ -f "$ROOT/platform/apps/api/dist/main.js" ] || warn "API not built ($ROOT/platform/apps/api/dist/main.js) — run ./setup.sh (or ./start.sh --prod) before the unit will start."

# Service account (the #1 startup failure is a non-existent User=). Create it if missing.
if id "$SERVICE_USER" >/dev/null 2>&1; then ok "service user '$SERVICE_USER' exists"
else say "Creating service user '$SERVICE_USER'"; run "useradd --system --no-create-home --home-dir '$ROOT' --shell /usr/sbin/nologin '$SERVICE_USER'"; fi
# The units run as $SERVICE_USER, which must read the tree (.env, dist, node_modules).
run "chown -R '$SERVICE_USER':'$SERVICE_USER' '$ROOT'"

# Render a template (placeholders → real values) to /etc/systemd/system/<name>.
render_unit() { # <src-template> <dst-name>
  local src="$1" dst="/etc/systemd/system/$2"
  say "Installing $2"
  if [ "$DRY_RUN" = 1 ]; then
    printf '  %s(render %s → %s, substituting ROOT/USER/NODE/NPM)%s\n' "$c_d" "$src" "$dst" "$c_0"
  else
    sed -e "s|__CAGIS_ROOT__|$ROOT|g" -e "s|__CAGIS_USER__|$SERVICE_USER|g" \
        -e "s|__NODE_BIN__|$NODE_BIN|g" -e "s|__NPM_BIN__|$NPM_BIN|g" "$src" > "$dst"
  fi
  ok "wrote $dst"
}

render_unit "$HERE/cagis-api.service" cagis-api.service
render_unit "$HERE/cagis-web.service" cagis-web.service
UNITS="cagis-api cagis-web"

# Optional gateways — render from the units shipped alongside each gateway. We wire the REAL secret from
# the API .env (so they never run with the shipped CHANGE-ME placeholder) and point them at the local API,
# but we DO NOT enable/start them: the MCP gateway is internet-facing and needs a deployment-specific
# public URL reviewed first. They are installed DISABLED with explicit next steps — never live with a
# placeholder secret (which would seal OAuth tokens with a publicly-known key).
GW_INSTALLED=""
if [ "$GATEWAYS" = 1 ]; then
  GW_SECRET="$(grep -E '^CAGIS_GATEWAY_SECRET=' "$ROOT/platform/apps/api/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"' || true)"
  [ -n "$GW_SECRET" ] || warn "CAGIS_GATEWAY_SECRET not found in the API .env — the gateway units will keep their CHANGE-ME placeholder; set it before starting them."
  for gw in mcp-gateway llm-gateway; do
    src="$ROOT/platform/services/$gw/cagis-$gw.service"
    [ -f "$src" ] || { warn "no unit at $src — skipping $gw"; continue; }
    say "Installing cagis-$gw (disabled — review before starting)"
    dst="/etc/systemd/system/cagis-$gw.service"
    if [ "$DRY_RUN" = 1 ]; then
      printf '  %s(render → %s: path→%s, node→%s, secret from .env, API base→loopback)%s\n' "$c_d" "$dst" "$ROOT" "$NODE_BIN" "$c_0"
    else
      sed -e "s|/srv/CAGIS|$ROOT|g" -e "s|/usr/bin/env node|$NODE_BIN|g" -e "s|^User=.*|User=$SERVICE_USER|" \
          -e "s|^Environment=CAGIS_API_BASE=.*|Environment=CAGIS_API_BASE=http://127.0.0.1:8091|" \
          "$src" > "$dst"
      # Wire the real secret only when we have one; otherwise the unit keeps its CHANGE-ME placeholder
      # AND stays disabled (below), so it never runs live with a public default.
      [ -n "$GW_SECRET" ] && sed -i.bak "s|^Environment=CAGIS_GATEWAY_SECRET=.*|Environment=CAGIS_GATEWAY_SECRET=$GW_SECRET|" "$dst" && rm -f "$dst.bak"
    fi
    GW_INSTALLED="$GW_INSTALLED cagis-$gw"
    ok "installed cagis-$gw (NOT started)"
  done
fi

say "Enabling: $UNITS"
run "systemctl daemon-reload"
run "systemctl enable --now $UNITS"

printf '\n%s✓ systemd units installed%s\n' "$c_g" "$c_0"
printf '  Status:  %ssystemctl status %s%s\n' "$c_b" "$UNITS" "$c_0"
printf '  Logs:    %sjournalctl -u cagis-api -f%s\n' "$c_b" "$c_0"
printf '  Verify:  %scurl -s http://127.0.0.1:8091/healthz%s\n' "$c_b" "$c_0"
if [ -n "$GW_INSTALLED" ]; then
  printf '\n  %s!%s Gateways installed but NOT started (each is deployment-specific):\n' "$c_y" "$c_0"
  printf '     For the MCP gateway, set CAGIS_GATEWAY_PUBLIC_URL in its unit (the public connector URL), then:\n'
  printf '     %ssudo systemctl enable --now%s%s\n' "$c_b" "$c_0" "$GW_INSTALLED"
fi
printf '  Reverse proxy + TLS: see %splatform/DEPLOY.md%s §6 and platform/deploy/nginx/.\n' "$c_b" "$c_0"
