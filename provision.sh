#!/usr/bin/env bash
# CAGIS.ai — provision a FRESH server. Installs the system prerequisites the shell/systemd deploy needs:
# Node.js 22, PostgreSQL 16 (+ client), nginx, git, and a `cagis` service account. Run this ONCE on a
# brand-new box that has nothing on it, as root (or a sudo user). Idempotent — anything already present
# and new enough is skipped.
#
#   sudo ./provision.sh                 install Node + PostgreSQL 16 + nginx + service user
#   sudo ./provision.sh --no-nginx      skip nginx (you terminate TLS elsewhere)
#   sudo ./provision.sh --no-postgres   skip Postgres (you point DATABASE_URL at an external DB)
#   ./provision.sh --dry-run            print exactly what WOULD run, install nothing (inspect first)
#
# Supported: Debian/Ubuntu (apt), RHEL/Rocky/Alma/Fedora (dnf), macOS (brew, for local trials). On any
# other OS it prints the manual package list and exits. After this: ./setup.sh → ./start.sh (or install
# the systemd units — see platform/deploy/systemd/ and DEPLOY.md).

set -euo pipefail
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# Minimal pretty output (stack-lib isn't sourced here — provision runs before the app env exists).
if [ -t 1 ]; then c_b=$'\033[34m'; c_g=$'\033[32m'; c_r=$'\033[31m'; c_y=$'\033[33m'; c_d=$'\033[2m'; c_0=$'\033[0m'
else c_b=''; c_g=''; c_r=''; c_y=''; c_d=''; c_0=''; fi
say()  { printf '%s==>%s %s\n' "$c_b" "$c_0" "$*"; }
ok()   { printf '  %s✓%s %s\n'  "$c_g" "$c_0" "$*"; }
warn() { printf '  %s!%s %s\n'  "$c_y" "$c_0" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$c_r" "$c_0" "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

NGINX=1; POSTGRES=1; DRY_RUN=0; NODE_MAJOR=22; NODE_MIN_MINOR=12; PG_MAJOR=16; SERVICE_USER=cagis
for arg in "$@"; do
  case "$arg" in
    --no-nginx) NGINX=0 ;;
    --no-postgres) POSTGRES=0 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done

# Root/sudo: package installs need it. brew must NOT run as root. --dry-run needs neither.
SUDO=""
if [ "$DRY_RUN" = 0 ] && [ "$(id -u)" -ne 0 ]; then
  have sudo || die "this needs root — re-run as root or install sudo (or use --dry-run to preview)."
  SUDO="sudo"
fi
# Run a privileged command (or just print it under --dry-run).
run() { if [ "$DRY_RUN" = 1 ]; then printf '  %s$ %s%s\n' "$c_d" "$*" "$c_0"; else eval "$@"; fi; }

# --- detect the package manager / OS ---
PM=""; OS_NAME=""; CODENAME=""
if have apt-get; then PM=apt
elif have dnf; then PM=dnf
elif have yum; then PM=yum
elif have brew; then PM=brew
fi
if [ -r /etc/os-release ]; then . /etc/os-release; OS_NAME="${PRETTY_NAME:-$ID}"; CODENAME="${VERSION_CODENAME:-}"; fi
[ -n "$PM" ] || die "no supported package manager found (need apt, dnf/yum, or brew).
  Install manually: Node >= ${NODE_MAJOR}.${NODE_MIN_MINOR}, PostgreSQL ${PG_MAJOR} + client, nginx, git — then run ./setup.sh."

DRYLABEL=""; [ "$DRY_RUN" = 1 ] && DRYLABEL=", DRY-RUN"
say "CAGIS.ai provisioning  (pkg manager: $PM${OS_NAME:+, $OS_NAME}$DRYLABEL)"
[ "$PM" = brew ] && [ "$(id -u)" -eq 0 ] && die "do NOT run Homebrew as root — re-run ./provision.sh as your normal user."

# The API needs Node >= ${NODE_MAJOR}.${NODE_MIN_MINOR} (root package.json engines) — a major-only check would accept an old
# 22.x and skip the upgrade. Takes a process.versions.node string ("22.12.0"); anything unparseable is too old.
node_version_ok() { local v="${1:-}" a b; case "$v" in [0-9]*.[0-9]*) ;; *) return 1 ;; esac; a="${v%%.*}"; b="${v#*.}"; b="${b%%.*}"; case "$a$b" in *[!0-9]*) return 1 ;; esac; [ "$a" -gt "$NODE_MAJOR" ] || { [ "$a" -eq "$NODE_MAJOR" ] && [ "$b" -ge "$NODE_MIN_MINOR" ]; }; }
node_ok() { have node && node_version_ok "$(node -p 'process.versions.node' 2>/dev/null)"; }

# --- base packages (curl/gnupg/git/ca-certs) ---
install_base() {
  say "Base tools (curl, ca-certificates, gnupg, git)"
  case "$PM" in
    apt) run "$SUDO apt-get update -y"; run "DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y curl ca-certificates gnupg git lsb-release" ;;
    dnf) run "$SUDO dnf install -y curl ca-certificates gnupg2 git" ;;
    yum) run "$SUDO yum install -y curl ca-certificates gnupg2 git" ;;
    brew) run "brew install curl git" ;;
  esac
}

# --- Node.js (NodeSource on Linux, brew on macOS) ---
install_node() {
  if node_ok; then ok "Node $(node -v) already present (>= ${NODE_MAJOR}.${NODE_MIN_MINOR}) — skipping"; return; fi
  say "Node.js ${NODE_MAJOR}.x"
  case "$PM" in
    # NOTE: no `-E` after $SUDO — when running as root $SUDO is empty and `| -E bash -` would be an
    # orphaned invalid command. The NodeSource script reads /etc/os-release (a file), so it needs no env.
    apt) run "curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR}.x | $SUDO bash -"; run "DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y nodejs" ;;
    dnf) run "curl -fsSL https://rpm.nodesource.com/setup_${NODE_MAJOR}.x | $SUDO bash -"; run "$SUDO dnf install -y nodejs"; run "$SUDO dnf upgrade -y nodejs" ;;
    yum) run "curl -fsSL https://rpm.nodesource.com/setup_${NODE_MAJOR}.x | $SUDO bash -"; run "$SUDO yum install -y nodejs"; run "$SUDO yum update -y nodejs" ;;
    brew) run "brew install node@${NODE_MAJOR}"; run "brew upgrade node@${NODE_MAJOR} || true"; run "brew link --overwrite --force node@${NODE_MAJOR}" ;;
  esac
  node_ok || [ "$DRY_RUN" = 1 ] || warn "node still not >= ${NODE_MAJOR}.${NODE_MIN_MINOR} after install — check the NodeSource output above"
}

# --- PostgreSQL server + client (PGDG on Linux for a pinned 16, brew on macOS) ---
install_postgres() {
  [ "$POSTGRES" = 1 ] || { ok "Skipping Postgres (--no-postgres; point DATABASE_URL at your external DB)"; return; }
  # Idempotency: skip if a Postgres SERVER is already present (client alone isn't enough to run a DB).
  if have pg_ctl || have postgres || { have systemctl && systemctl list-unit-files 'postgresql*' 2>/dev/null | grep -q .; }; then
    ok "PostgreSQL server already present — skipping install"; return
  fi
  say "PostgreSQL ${PG_MAJOR} (server + client) via PGDG"
  case "$PM" in
    apt)
      run "$SUDO install -d /usr/share/postgresql-common/pgdg"
      run "$SUDO curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc"
      run "echo \"deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${CODENAME:-\$(. /etc/os-release; echo \$VERSION_CODENAME)}-pgdg main\" | $SUDO tee /etc/apt/sources.list.d/pgdg.list >/dev/null"
      run "$SUDO apt-get update -y"
      run "DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y postgresql-${PG_MAJOR} postgresql-client-${PG_MAJOR}"
      run "$SUDO systemctl enable --now postgresql" ;;
    dnf|yum)
      # PGDG's EL repo is keyed by the RHEL major (`rpm -E %{rhel}`). That macro is UNDEFINED on Fedora,
      # so on Fedora fall back to the distro's own postgresql-server (recent Fedora ships PG 16/17).
      RHEL_VER="$(rpm -E %{rhel} 2>/dev/null || true)"
      if [ "${ID:-}" != "fedora" ] && printf '%s' "$RHEL_VER" | grep -qE '^[0-9]+$'; then
        run "$SUDO $PM install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-${RHEL_VER}-x86_64/pgdg-redhat-repo-latest.noarch.rpm"
        run "$SUDO $PM -qy module disable postgresql || true"
        run "$SUDO $PM install -y postgresql${PG_MAJOR}-server postgresql${PG_MAJOR}"
        run "$SUDO /usr/pgsql-${PG_MAJOR}/bin/postgresql-${PG_MAJOR}-setup initdb"
        run "$SUDO systemctl enable --now postgresql-${PG_MAJOR}"
      else
        warn "Fedora/unknown EL — installing the distro postgresql-server (not PGDG-pinned ${PG_MAJOR})"
        run "$SUDO $PM install -y postgresql-server postgresql"
        run "$SUDO /usr/bin/postgresql-setup --initdb"
        run "$SUDO systemctl enable --now postgresql"
      fi ;;
    brew)
      run "brew install postgresql@${PG_MAJOR}"
      run "brew services start postgresql@${PG_MAJOR}" ;;
  esac
  ok "PostgreSQL ${PG_MAJOR} installed + started"
}

# --- nginx (reverse proxy / TLS front door) ---
install_nginx() {
  [ "$NGINX" = 1 ] || { ok "Skipping nginx (--no-nginx)"; return; }
  if have nginx; then ok "nginx already present — skipping"; return; fi
  say "nginx"
  case "$PM" in
    apt) run "DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y nginx" ;;
    dnf) run "$SUDO dnf install -y nginx" ;;
    yum) run "$SUDO yum install -y nginx" ;;
    brew) run "brew install nginx" ;;
  esac
  [ "$PM" = brew ] || run "$SUDO systemctl enable --now nginx"
  ok "nginx installed"
}

# --- service account for the systemd units (Linux only; matches DEPLOY.md + the unit files) ---
install_service_user() {
  [ "$PM" = brew ] && return
  if id "$SERVICE_USER" >/dev/null 2>&1; then ok "service user '$SERVICE_USER' already exists — skipping"; return; fi
  say "Service account '$SERVICE_USER' (system, no login)"
  run "$SUDO useradd --system --no-create-home --home-dir /srv/CAGIS --shell /usr/sbin/nologin $SERVICE_USER"
  ok "created '$SERVICE_USER'"
}

install_base
install_node
install_postgres
install_nginx
install_service_user

printf '\n%s✓ provisioning complete%s\n\n' "$c_g" "$c_0"
EXTRAS=""; [ "$POSTGRES" = 1 ] && EXTRAS="$EXTRAS, PostgreSQL $PG_MAJOR"; [ "$NGINX" = 1 ] && EXTRAS="$EXTRAS, nginx"
SUDO_HINT="sudo "; [ "$(id -u)" -eq 0 ] && SUDO_HINT=""   # you're already root → drop the sudo prefix
cat <<EOF
Installed: Node $NODE_MAJOR$EXTRAS. Next:

  ${c_b}./setup.sh${c_0}       write the API .env (secrets), install deps, init+migrate the DB, build, seed admin
  ${c_b}./start.sh --prod${c_0}   run the stack (or install the systemd units — see below)

Run as a service (systemd, survives reboot/crash):
  ${c_b}${SUDO_HINT}platform/deploy/systemd/install-systemd.sh${c_0}     install + enable cagis-api, cagis-web (+ gateways)

Reverse proxy + TLS:  see ${c_b}platform/DEPLOY.md${c_0} §6 and platform/deploy/nginx/.
EOF
